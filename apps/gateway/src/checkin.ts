/**
 * Bounded check-in — read connected mail on a schedule and post a thread
 * message only when something is worth raising. Unchanged or ordinary mail
 * stays quiet. Calendar connectors are not in this hive, so mail is the
 * source that already exists.
 */
import type { Database } from "bun:sqlite";
import type { FetchOne, MailboxPoller } from "@hivekit/connectors";
import { ensureNamedThread, insertOpMessage, readState, writeState } from "./triggers";

const URGENT = /\b(urgent|asap|action required|deadline|overdue|important)\b/i;
const MAX_LIST = 8;
const MAX_POLL = 20;

export interface CheckinDeps {
  db: Database;
  poller?: MailboxPoller | null;
  folders?: string[];
  intervalMs: number;
  broadcast?: (event: string, payload: unknown) => void;
}

export class CheckinLoop {
  #timer: ReturnType<typeof setInterval> | null = null;
  #running = false;

  constructor(private readonly deps: CheckinDeps) {}

  start(): void {
    if (!this.deps.poller || this.#timer) return;
    void this.tick();
    this.#timer = setInterval(() => {
      void this.tick();
    }, this.deps.intervalMs);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  async tick(): Promise<{ posted: boolean; reason: string }> {
    if (!this.deps.poller || this.#running) return { posted: false, reason: "idle" };
    this.#running = true;
    try {
      const folder = this.deps.folders?.[0] ?? "INBOX";
      const lastUid = Number(readState(this.deps.db, "checkin.mail.last_uid") ?? "0");
      const messages: FetchOne[] = [];
      await this.deps.poller.poll(folder, { sinceUid: 0 }, async (m) => {
        if (messages.length < MAX_POLL) messages.push(m);
      });
      const maxUid = messages.reduce((n, m) => Math.max(n, m.uid), lastUid);
      const seeded = Boolean(readState(this.deps.db, "checkin.mail.seeded"));
      if (!seeded) {
        writeState(this.deps.db, "checkin.mail.seeded", "1");
        writeState(this.deps.db, "checkin.mail.last_uid", String(maxUid));
        const urgentNow = messages.filter((m) => isWorthRaising(m));
        if (urgentNow.length === 0) return { posted: false, reason: "baseline" };
        this.#post(urgentNow);
        return { posted: true, reason: "urgent-baseline" };
      }

      const fresh = messages.filter((m) => m.uid > lastUid);
      writeState(this.deps.db, "checkin.mail.last_uid", String(maxUid));
      const worth = fresh.filter((m) => isWorthRaising(m));
      if (worth.length === 0) return { posted: false, reason: fresh.length ? "nothing-worth-raising" : "quiet" };
      this.#post(worth);
      return { posted: true, reason: "raised" };
    } catch (err) {
      console.error(`[checkin] ${(err as Error).message.slice(0, 200)}`);
      return { posted: false, reason: "error" };
    } finally {
      this.#running = false;
    }
  }

  #post(items: FetchOne[]): void {
    const threadId = ensureNamedThread(this.deps.db, "check-in", "Check-in");
    const lines = items.slice(0, MAX_LIST).map((m) => `- ${m.subject} (${m.from})`);
    const body = `Check-in: ${items.length} item(s) worth a look.\n${lines.join("\n")}`;
    insertOpMessage(this.deps.db, threadId, body, this.deps.broadcast, "system");
  }
}

export function isWorthRaising(m: FetchOne): boolean {
  return URGENT.test(m.subject);
}
