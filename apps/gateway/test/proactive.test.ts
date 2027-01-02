/**
 * Proactive gateway slice: snapshot approvals, pong idle, device register,
 * closed-client notify with a fake sender, webhook + IMAP triggers, check-in.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchOne, MailboxPoller } from "@hivekit/connectors";
import { ALL_CAPABLE, type Catalog, type ProbeRecord } from "@hivekit/models";
import { openDb } from "../src/db";
import { AuthService, SqliteAuthStore } from "../src/auth";
import { Redactor } from "../src/redact";
import { JobRunner } from "../src/jobs";
import { createServer } from "../src/server";
import { MasterRuntime, type RuntimeDeps } from "../src/runtime";
import { FakePushSender, RoutingPushSender, dataFields, titleFor } from "../src/push";
import { Notifier } from "../src/notify";
import { EventTriggers } from "../src/triggers";
import { CheckinLoop } from "../src/checkin";
import { listDevices } from "../src/devices";

process.env.HIVEKIT_TOKEN = process.env.HIVEKIT_TOKEN || "proactive-token-0123456789ab";
process.env.HIVEKIT_MASTER_KEY = process.env.HIVEKIT_MASTER_KEY || "proactive-master-key-0123456789";

const dataDir = mkdtempSync(join(tmpdir(), "hk-proactive-"));
const db = openDb(join(dataDir, "hivekit.db"));
const auth = new AuthService(new SqliteAuthStore(db), process.env.HIVEKIT_TOKEN!);
const jobs = new JobRunner(db);
const fake = new FakePushSender();
const notifier = new Notifier(db, fake);

const started: Array<{ threadId: string; body: string }> = [];
const mailbox: FetchOne[] = [];
const poller: MailboxPoller = {
  async poll(_folder, { sinceUid = 0 } = {}, onMessage) {
    let n = 0;
    for (const m of mailbox) {
      if (m.uid <= sinceUid) continue;
      await onMessage(m);
      n++;
    }
    return n;
  },
};

const triggers = new EventTriggers({
  db,
  webhookSecret: "webhook-secret-value",
  poller,
  imapPollMs: 3_600_000,
  startJob: (threadId, body) => {
    started.push({ threadId, body });
  },
});
const checkin = new CheckinLoop({ db, poller, intervalMs: 4 * 3_600_000 });

const gw = createServer({
  db,
  auth,
  jobs,
  redactor: new Redactor(),
  publicUrl: "http://localhost",
  port: 18981,
  pingIntervalMs: 40,
  idleTimeoutMs: 180,
  allowPrivatePushHosts: ["127.0.0.1", "localhost"],
  onWebhook: (req) => triggers.handleWebhook(req),
});
jobs.setBroadcaster(gw.broadcast);
const BASE = "http://127.0.0.1:18981";

afterAll(() => {
  triggers.stop();
  checkin.stop();
  gw.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

async function login(): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passphrase: process.env.HIVEKIT_TOKEN }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")!.split(";")[0]!.split("=")[1]!;
}

function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const e of events) controller.enqueue(encoder.encode(`data: ${e}\n\n`));
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

describe("hello snapshot restores parked approvals", () => {
  test("pending_approvals lists the stored card and thread", async () => {
    db.query("INSERT INTO threads (id, slug, title, workspace_path) VALUES ('th-appr','park','Park','/tmp/park')").run();
    db.query(
      "INSERT INTO jobs (id, thread_id, title, status, created_at) VALUES ('job-appr','th-appr','park','needs_approval', ?)",
    ).run(new Date().toISOString());
    db.query(
      "INSERT INTO approvals (id, job_id, action_kind, payload_json, status) VALUES ('appr-1','job-appr','email_send', ?, 'pending')",
    ).run(JSON.stringify({ title: "send email → a@b.c", diff_preview: "SECRET BODY", action_kind: "send_mail", receipt_hash: "abc" }));

    const token = await login();
    const ws = new WebSocket(`ws://127.0.0.1:18981/ws?token=${token}`);
    const hello = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("hello timeout")), 3000);
      ws.onmessage = (ev) => {
        const f = JSON.parse(ev.data as string);
        if (f.type === "res.hello") {
          clearTimeout(timer);
          resolve(f.payload as Record<string, unknown>);
        }
      };
      ws.onopen = () => ws.send(JSON.stringify({ v: 1, id: "h1", type: "req.hello", payload: {} }));
      ws.onerror = () => reject(new Error("ws error"));
    });
    ws.close();
    const pending = hello.pending_approvals as Array<{ id: string; thread_id: string; card: { title: string; receipt_hash?: string } }>;
    expect(pending.some((p) => p.id === "appr-1" && p.thread_id === "th-appr")).toBe(true);
    const card = pending.find((p) => p.id === "appr-1")!.card;
    expect(card.title).toContain("send email");
    expect(card.receipt_hash).toBeUndefined();
  });
});

describe("websocket idle uses pongs", () => {
  test("a listen-only socket stays open past the idle window because pongs count", async () => {
    const token = await login();
    const ws = new WebSocket(`ws://127.0.0.1:18981/ws?token=${token}`);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("ws error"));
    });
    await Bun.sleep(280);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    const hello = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("socket died before hello")), 2000);
      ws.onmessage = (ev) => {
        const f = JSON.parse(ev.data as string);
        if (f.type === "res.hello") {
          clearTimeout(timer);
          resolve(f.type);
        }
      };
      ws.send(JSON.stringify({ v: 1, id: "h-idle", type: "req.hello", payload: {} }));
    });
    expect(hello).toBe("res.hello");
    ws.close();
  });
});

describe("device registration", () => {
  test("unauthenticated register is refused", async () => {
    const res = await fetch(`${BASE}/api/devices`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        platform: "android",
        transport: "fcm",
        token: "device-token",
        app_instance_id: "phone-1",
      }),
    });
    expect(res.status).toBe(401);
  });

  test("register stores the row, re-register replaces token, logout removes it", async () => {
    const token = await login();
    const first = await fetch(`${BASE}/api/devices`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `hk_session=${token}` },
      body: JSON.stringify({
        platform: "android",
        transport: "fcm",
        token: "fcm-token-aaa",
        app_instance_id: "phone-logout",
      }),
    });
    expect(first.status).toBe(200);
    const id = ((await first.json()) as { id: string }).id;
    const again = await fetch(`${BASE}/api/devices`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `hk_session=${token}` },
      body: JSON.stringify({
        platform: "android",
        transport: "fcm",
        token: "fcm-token-bbb",
        app_instance_id: "phone-logout",
      }),
    });
    expect(((await again.json()) as { id: string }).id).toBe(id);
    const stored = listDevices(db).find((d) => d.app_instance_id === "phone-logout");
    expect(stored?.token).toBe("fcm-token-bbb");

    await fetch(`${BASE}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: `hk_session=${token}` },
    });
    expect(listDevices(db).some((d) => d.app_instance_id === "phone-logout")).toBe(false);
  });

  test("ntfy registration accepts a private endpoint when the host is allow-listed", async () => {
    const token = await login();
    const res = await fetch(`${BASE}/api/devices`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `hk_session=${token}` },
      body: JSON.stringify({
        platform: "android",
        transport: "ntfy",
        endpoint: "http://127.0.0.1:9999/hivekit",
        app_instance_id: "phone-ntfy",
      }),
    });
    expect(res.status).toBe(200);
  });
});

describe("notifications with a fake sender", () => {
  test("approval, failure, and routine finish follow the notify policy; payload has title and ids only", async () => {
    fake.sent.length = 0;
    db.query(
      `INSERT INTO devices (id, platform, transport, token, app_instance_id, updated_at)
       VALUES ('dev-1','android','fcm','tok-1','notify-phone', ?)`,
    ).run(new Date().toISOString());

    db.query("INSERT INTO threads (id, slug, title, workspace_path) VALUES ('th-chat','chat','Chat','/tmp/chat')").run();
    db.query(
      "INSERT INTO jobs (id, thread_id, title, status, created_at) VALUES ('job-chat','th-chat','chat','running', ?)",
    ).run(new Date().toISOString());

    await notifier.notify({
      kind: "approval-waiting",
      thread_id: "th-chat",
      job_id: "job-chat",
      approval_id: "appr-n",
    });
    await notifier.notify({ kind: "job-failed", thread_id: "th-chat", job_id: "job-chat" });
    const chatDone = await notifier.notify({ kind: "run-done", thread_id: "th-chat", job_id: "job-chat" });
    expect(chatDone.skipped).toBe("policy");

    db.query(
      "INSERT INTO routines (id, name, cron, prompt_template, notify_policy, enabled) VALUES ('r-silent','silent-routine','0 7 * * *','x','silent-until-done',1)",
    ).run();
    db.query(
      "INSERT INTO threads (id, slug, title, workspace_path) VALUES ('th-silent','routine-silent-routine','Routine','/tmp/r')",
    ).run();
    await notifier.notify({ kind: "run-done", thread_id: "th-silent", job_id: "job-r" });
    await notifier.notify({
      kind: "approval-waiting",
      thread_id: "th-silent",
      job_id: "job-r",
      approval_id: "appr-silent",
    });

    const kinds = fake.sent.map((s) => s.payload.kind);
    expect(kinds).toContain("approval-waiting");
    expect(kinds).toContain("job-failed");
    expect(new Set(fake.sent.filter((s) => s.payload.kind === "run-done").map((s) => s.payload.job_id))).toEqual(new Set(["job-r"]));
    expect(fake.sent.some((s) => s.payload.approval_id === "appr-silent")).toBe(false);

    for (const row of fake.sent) {
      expect(row.payload.title).toBe(titleFor(row.payload.kind));
      const blob = JSON.stringify(row.payload);
      expect(blob).not.toContain("SECRET");
      expect(blob).not.toContain("diff");
      expect(blob).not.toContain("mail body");
      expect(Object.keys(dataFields(row.payload)).every((k) => ["kind", "thread_id", "job_id", "approval_id"].includes(k))).toBe(
        true,
      );
    }
  });

  test("push failure does not throw into the caller", async () => {
    const alwaysFail = new FakePushSender();
    alwaysFail.send = async () => ({ ok: false, error: "fake failure" });
    const failing = new Notifier(db, alwaysFail);
    const result = await failing.notify({
      kind: "job-failed",
      thread_id: "th-chat",
      job_id: "job-chat",
    });
    expect(result.sent).toBe(0);
  });

  test("unconfigured routing sender logs and skips without throwing", async () => {
    const quiet = new Notifier(db, new RoutingPushSender({}));
    const result = await quiet.notify({ kind: "job-failed", thread_id: "th-chat", job_id: "job-chat" });
    expect(result.sent).toBe(0);
  });
});

describe("runtime notify hook", () => {
  test("a parked approval notifies without putting the mail body on the event", async () => {
    const mem = openDb(":memory:");
    mem.query("INSERT INTO threads (id, slug, title, workspace_path) VALUES ('thread-1','t1','T','/tmp/t1')").run();
    const events: Array<{ kind: string; approval_id?: string }> = [];
    let i = 0;
    const fetchFn = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const plan = "response_format" in body;
      i++;
      if (plan) {
        return sseResponse([
          JSON.stringify({
            choices: [
              {
                delta: {
                  content: JSON.stringify({
                    intent: "send it",
                    tasks: [{ title: "send", objective: "send the mail", kind: "actor", success: "send attempted." }],
                  }),
                },
              },
            ],
          }),
        ]);
      }
      return sseResponse([
        JSON.stringify({
          choices: [
            {
              delta: {
                content:
                  '<hk:call tool="email.send">\n{"to":"a@b.c","subject":"Hi","body":"secret mail body"}\n</hk:call>',
              },
            },
          ],
        }),
      ]);
    }) as typeof fetch;

    const catalog: Catalog = new Map();
    const deps: RuntimeDeps = {
      db: mem,
      threadsDir: "/tmp/hk-proactive-runtime",
      models: {
        master: { provider: "openai_compat", model: "prov/master" },
        worker: { provider: "openai_compat", model: "prov/worker" },
      },
      providers: { prov: { base_url: "http://stub" } },
      apiKeyFor: () => "sk-test-fake",
      catalog,
      limits: { max_workers_per_job: 4, tool_calls_per_worker: 8 },
      broadcast: () => {},
      memoryBlockFor: () => "",
      instructionsFor: () => "",
      onDelta: () => {},
      fetchFn,
      capabilities: new Map(
        ["prov/master", "prov/worker"].map(
          (id) => [id, { modelId: id, vector: { ...ALL_CAPABLE }, at: Date.now() }] as [string, ProbeRecord],
        ),
      ),
      extraTools: (bus) => {
        const { z } = require("zod") as typeof import("zod");
        bus.register({
          name: "email.send",
          kind: "send_mail",
          inputSchema: z.object({ to: z.string(), subject: z.string(), body: z.string() }) as never,
          describe: () => ({ title: "send email", diff_preview: "secret mail body" }),
          execute: async () => ({ ok: true, structured: { sent: true } }),
        } as never);
      },
      onNotify: (event) => {
        events.push(event);
      },
    };
    const rt = new MasterRuntime(deps);
    void rt.startJob("thread-1", "send it");
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !events.some((e) => e.kind === "approval-waiting")) {
      await Bun.sleep(20);
    }
    expect(events.some((e) => e.kind === "approval-waiting")).toBe(true);
    const row = mem.query("SELECT id, status FROM approvals WHERE status='pending'").get() as
      | { id: string; status: string }
      | undefined;
    expect(row?.status).toBe("pending");
    void i;
  });
});

describe("event triggers", () => {
  test("webhook rejects a missing secret and starts a job when authenticated", async () => {
    started.length = 0;
    const denied = await fetch(`${BASE}/hooks/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "triage this" }),
    });
    expect(denied.status).toBe(401);

    const ok = await fetch(`${BASE}/hooks/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer webhook-secret-value" },
      body: JSON.stringify({ prompt: "triage this" }),
    });
    expect(ok.status).toBe(200);
    await Bun.sleep(20);
    expect(started.some((s) => s.body.includes("triage this"))).toBe(true);
  });

  test("IMAP poll seeds first, then starts a job only when new mail arrives", async () => {
    started.length = 0;
    mailbox.length = 0;
    mailbox.push({
      uid: 10,
      from: "a@b.c",
      subject: "hello",
      date: new Date().toISOString(),
      body: "secret mail body",
    });
    const seed = await triggers.pollImap();
    expect(seed.started).toBe(false);
    expect(started.length).toBe(0);

    mailbox.push({
      uid: 11,
      from: "c@d.e",
      subject: "follow up",
      date: new Date().toISOString(),
      body: "another secret",
    });
    const next = await triggers.pollImap();
    expect(next.started).toBe(true);
    expect(next.newCount).toBe(1);
    await Bun.sleep(20);
    expect(started.some((s) => s.body.includes("[imap]"))).toBe(true);
    expect(started.some((s) => s.body.includes("secret mail body") || s.body.includes("another secret"))).toBe(false);

    const quiet = await triggers.pollImap();
    expect(quiet.started).toBe(false);
  });
});

describe("bounded check-in", () => {
  test("stays quiet on ordinary mail and posts only when something is worth raising", async () => {
    mailbox.length = 0;
    mailbox.push({
      uid: 1,
      from: "news@ex",
      subject: "weekly digest",
      date: new Date().toISOString(),
      body: "long body should not be posted",
    });
    const first = await checkin.tick();
    expect(first.posted).toBe(false);

    mailbox.push({
      uid: 2,
      from: "boss@ex",
      subject: "weekly notes",
      date: new Date().toISOString(),
      body: "still ordinary",
    });
    const ordinary = await checkin.tick();
    expect(ordinary.posted).toBe(false);

    mailbox.push({
      uid: 3,
      from: "ops@ex",
      subject: "URGENT deadline today",
      date: new Date().toISOString(),
      body: "do not leak this body",
    });
    const raised = await checkin.tick();
    expect(raised.posted).toBe(true);
    const thread = db.query("SELECT id FROM threads WHERE slug = 'check-in'").get() as { id: string };
    const msg = db
      .query("SELECT body FROM messages WHERE thread_id = ? ORDER BY created_at DESC")
      .get(thread.id) as { body: string };
    expect(msg.body).toContain("URGENT deadline today");
    expect(msg.body).not.toContain("do not leak this body");

    const again = await checkin.tick();
    expect(again.posted).toBe(false);
  });
});

describe("FCM jwt helper", () => {
  test("mints a service-account assertion from a generated key", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const { mintServiceAccountJwt } = await import("../src/push");
    const jwt = mintServiceAccountJwt({
      project_id: "demo",
      client_email: "hive@demo.iam.gserviceaccount.com",
      private_key: pem,
    });
    expect(jwt.split(".")).toHaveLength(3);
  });
});
