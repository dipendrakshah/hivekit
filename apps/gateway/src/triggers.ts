/**
 * Event triggers that start a job without a fresh chat.
 *
 * Authenticated webhook, plus an IMAP poll when mail credentials exist.
 * First IMAP observation records the current UID watermark and does not
 * replay the mailbox.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Database } from "bun:sqlite";
import { wrapUntrustedExternal, type FetchOne, type MailboxPoller } from "@hivekit/connectors";

const MAX_TRIGGER_BODY = 8_000;
const MAX_MAIL_PER_POLL = 20;

export interface TriggerDeps {
  db: Database;
  webhookSecret: string | null;
  poller?: MailboxPoller | null;
  folders?: string[];
  imapPollMs: number;
  startJob: (threadId: string, body: string) => Promise<void> | void;
  broadcast?: (event: string, payload: unknown) => void;
}

export class EventTriggers {
  #timer: ReturnType<typeof setInterval> | null = null;
  #polling = false;

  constructor(private readonly deps: TriggerDeps) {}

  start(): void {
    if (this.deps.poller && !this.#timer) {
      void this.pollImap();
      this.#timer = setInterval(() => {
        void this.pollImap();
      }, this.deps.imapPollMs);
    }
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  async handleWebhook(req: Request): Promise<Response> {
    if (!this.deps.webhookSecret) {
      return Response.json({ error: "webhook not configured" }, { status: 404 });
    }
    const presented = webhookSecretFrom(req);
    if (!presented || !secretEqual(presented, this.deps.webhookSecret)) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    let prompt = "Webhook trigger fired";
    const raw = await req.text();
    if (raw.trim()) {
      try {
        const json = JSON.parse(raw) as { prompt?: unknown; text?: unknown; body?: unknown };
        const candidate = [json.prompt, json.text, json.body].find((v) => typeof v === "string" && v.trim());
        if (typeof candidate === "string") prompt = candidate.trim().slice(0, MAX_TRIGGER_BODY);
        else prompt = `Webhook trigger fired\n${raw.slice(0, MAX_TRIGGER_BODY)}`;
      } catch {
        prompt = raw.trim().slice(0, MAX_TRIGGER_BODY);
      }
    }
    const threadId = ensureNamedThread(this.deps.db, "webhook", "Webhook");
    const body = `[webhook] ${prompt}`;
    insertOpMessage(this.deps.db, threadId, body, this.deps.broadcast);
    void Promise.resolve(this.deps.startJob(threadId, body)).catch((err) => {
      console.error(`[webhook] job failed: ${(err as Error).message.slice(0, 200)}`);
    });
    return Response.json({ ok: true, thread_id: threadId });
  }

  async pollImap(): Promise<{ started: boolean; newCount: number }> {
    if (!this.deps.poller || this.#polling) return { started: false, newCount: 0 };
    this.#polling = true;
    try {
      const folder = this.deps.folders?.[0] ?? "INBOX";
      const lastUid = Number(readState(this.deps.db, "trigger.imap.last_uid") ?? "0");
      const messages: FetchOne[] = [];
      await this.deps.poller.poll(folder, { sinceUid: lastUid }, async (m) => {
        if (messages.length < MAX_MAIL_PER_POLL) messages.push(m);
      });
      const maxUid = messages.reduce((n, m) => Math.max(n, m.uid), lastUid);
      if (!readState(this.deps.db, "trigger.imap.seeded")) {
        writeState(this.deps.db, "trigger.imap.seeded", "1");
        writeState(this.deps.db, "trigger.imap.last_uid", String(maxUid));
        return { started: false, newCount: 0 };
      }
      const fresh = messages.filter((m) => m.uid > lastUid);
      if (fresh.length === 0) return { started: false, newCount: 0 };
      writeState(this.deps.db, "trigger.imap.last_uid", String(maxUid));
      const digest = fresh
        .map((m) => `${m.uid}\t${m.from}\t${m.subject}\t${m.date}`)
        .join("\n");
      const threadId = ensureNamedThread(this.deps.db, "inbox", "Inbox");
      const body = `[imap] ${fresh.length} new message(s)\n${wrapUntrustedExternal(`imap:${folder}`, digest)}`;
      insertOpMessage(this.deps.db, threadId, body, this.deps.broadcast);
      void Promise.resolve(this.deps.startJob(threadId, body)).catch((err) => {
        console.error(`[imap] job failed: ${(err as Error).message.slice(0, 200)}`);
      });
      return { started: true, newCount: fresh.length };
    } catch (err) {
      console.error(`[imap] poll failed: ${(err as Error).message.slice(0, 200)}`);
      return { started: false, newCount: 0 };
    } finally {
      this.#polling = false;
    }
  }
}

export function webhookSecretFrom(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  return req.headers.get("x-hivekit-webhook-secret");
}

function secretEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

export function ensureNamedThread(db: Database, slug: string, title: string): string {
  const existing = db.query("SELECT id FROM threads WHERE slug = ?").get(slug) as { id: string } | undefined;
  if (existing) return existing.id;
  const id = randomUUID();
  db.query("INSERT INTO threads (id, slug, title, workspace_path) VALUES (?, ?, ?, ?)").run(
    id,
    slug,
    title,
    `/data/threads/${slug}`,
  );
  return id;
}

export function insertOpMessage(
  db: Database,
  threadId: string,
  body: string,
  broadcast?: (event: string, payload: unknown) => void,
  role: "op" | "system" = "op",
): void {
  const id = randomUUID();
  const created_at = new Date().toISOString();
  db.query("INSERT INTO messages (id, thread_id, role, body, artifact_refs) VALUES (?, ?, ?, ?, '[]')").run(
    id,
    threadId,
    role,
    body,
  );
  broadcast?.("event.thread", {
    message: { id, thread_id: threadId, role, body, card: null, artifact_refs: [], created_at },
  });
}

export function readState(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function writeState(db: Database, key: string, value: string): void {
  db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}
