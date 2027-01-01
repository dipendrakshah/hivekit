/**
 * Live wiring: connector tools on the job bus, routine create/list + scheduler
 * ticks, and boot recovery that re-drives MasterRuntime jobs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ToolBus } from "@hivekit/tools";
import { SiteRepo } from "@hivekit/connectors";
import { ALL_CAPABLE, type Catalog, type ProbeRecord } from "@hivekit/models";
import { openDb } from "../src/db";
import { Vault } from "../src/vault";
import { loadXCredentials, registerGatewayTools } from "../src/tools";
import { RoutineScheduler } from "../src/scheduler";
import { recoverGatewayOnBoot } from "../src/boot";
import { JobRunner } from "../src/jobs";
import { MasterRuntime, type RuntimeDeps } from "../src/runtime";
import { AuthService, SqliteAuthStore } from "../src/auth";
import { Redactor } from "../src/redact";
import { createServer } from "../src/server";

function memoryVault() {
  const rows = new Map<string, Uint8Array>();
  return new Vault(
    {
      get: (ref) => (rows.has(ref) ? { ciphertext: rows.get(ref)! } : null),
      set: (ref, ct) => void rows.set(ref, ct),
      delete: (ref) => void rows.delete(ref),
    },
    "wiring-master-key-0123456789",
  );
}

function busWith(deps: Parameters<typeof registerGatewayTools>[1] = {}) {
  const bus = new ToolBus({ verifyReceipt: async () => ({ ok: true }) });
  registerGatewayTools(bus, deps, "thread-1");
  return bus;
}

describe("connector tools on the live bus", () => {
  test("registers web, X, email, and job fs tools", () => {
    const names = busWith().list().sort();
    expect(names).toContain("web.fetch");
    expect(names).toContain("rss.read");
    expect(names).toContain("x.draft");
    expect(names).toContain("x.post");
    expect(names).toContain("email.fetch");
    expect(names).toContain("email.send");
    expect(names).toContain("fs.read");
    expect(names).toContain("fs.write");
  });

  test("site factory registers commit/push when a clone exists; fs.write stays unique", async () => {
    const root = mkdtempSync(join(tmpdir(), "hk-wire-site-"));
    const sh = async (args: string[], cwd?: string) => {
      const p = Bun.spawn(args, { cwd });
      if ((await p.exited) !== 0) throw new Error(args.join(" "));
    };
    await sh(["git", "init", "-q", join(root, "site")]);
    await Bun.write(join(root, "site", "index.html"), "hi\n");
    await sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], join(root, "site"));
    await sh(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "seed"], join(root, "site"));

    const bus = busWith({
      dataDir: root,
      siteRepo: new SiteRepo({ cloneDir: join(root, "site"), branch: "main" }),
    });
    expect(bus.list()).toContain("site.commit");
    expect(bus.list()).toContain("site.push");
    expect(bus.list().filter((n) => n === "fs.write")).toHaveLength(1);
    rmSync(root, { recursive: true, force: true });
  });

  test("x.post and email.send stay always-ask on the live bus", async () => {
    const bus = busWith();
    const ctx = { jobId: "j", threadId: "t", workDir: "/tmp" };
    const post = await bus.run(
      { tool: "x.post", input: { text: "hello" } },
      ctx,
      { hasRawUntrusted: false },
    );
    expect(post.decision.go).toBe(false);
    expect(post.decision).toMatchObject({ code: "needs-approval" });

    const send = await bus.run(
      { tool: "email.send", input: { to: "op@ex.dev", subject: "hi", body: "digest" } },
      ctx,
      { hasRawUntrusted: false },
    );
    expect(send.decision.go).toBe(false);
    expect(send.decision).toMatchObject({ code: "needs-approval" });
  });

  test("vault credentials win over env for X", async () => {
    const vault = memoryVault();
    await vault.set("x.consumer_key", "vault-ck");
    await vault.set("x.consumer_secret", "vault-cs");
    await vault.set("x.access_token_key", "vault-atk");
    await vault.set("x.access_token_secret", "vault-ats");
    const creds = await loadXCredentials({
      vault,
      env: {
        X_CONSUMER_KEY: "env-ck",
        X_CONSUMER_SECRET: "env-cs",
        X_ACCESS_TOKEN: "env-atk",
        X_ACCESS_TOKEN_SECRET: "env-ats",
      },
    });
    expect(creds?.consumer_key).toBe("vault-ck");
    expect(creds?.access_token_secret).toBe("vault-ats");
  });

  test("env credentials fill in when the vault is empty", async () => {
    const creds = await loadXCredentials({
      env: {
        X_CONSUMER_KEY: "env-ck",
        X_CONSUMER_SECRET: "env-cs",
        X_ACCESS_TOKEN: "env-atk",
        X_ACCESS_TOKEN_SECRET: "env-ats",
      },
    });
    expect(creds?.consumer_key).toBe("env-ck");
  });
});

describe("routine scheduler + protocol frames", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "hk-wire-rt-"));
  const db = openDb(join(dataDir, "hivekit.db"));
  const jobs = new JobRunner(db);
  const fired: string[] = [];
  const runtime = {
    startJob: async (_threadId: string, body: string) => {
      fired.push(body);
      return "job-routine";
    },
  } as unknown as MasterRuntime;

  const scheduler = new RoutineScheduler({
    db,
    jobs,
    runtime,
    seed: [{ name: "seeded-sweep", cron: "0 7 * * *", prompt: "seed prompt", notify: "always" }],
    now: () => new Date("2026-08-27T03:00:00.000Z"),
  });

  const auth = new AuthService(new SqliteAuthStore(db), "wiring-token-0123456789abcdef");
  const gw = createServer({
    db,
    auth,
    jobs,
    runtime,
    routines: scheduler,
    redactor: new Redactor(),
    publicUrl: "http://localhost",
    port: 18981,
  });
  const BASE = "http://127.0.0.1:18981";

  afterAll(() => {
    scheduler.stop();
    gw.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  test("seed inserts the config routine so hello can list it", async () => {
    scheduler.seedFromConfig();
    expect(scheduler.list().some((r) => r.name === "seeded-sweep")).toBe(true);
  });

  test("req.routine.create persists a routine; hello snapshot lists it", async () => {
    const login = await fetch(`${BASE}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ passphrase: "wiring-token-0123456789abcdef" }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

    const ws = new WebSocket(`ws://127.0.0.1:18981/ws?token=${cookie.split("=")[1]}`);
    const frames: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws timeout")), 8_000);
      ws.onmessage = (ev) => {
        const f = JSON.parse(ev.data as string);
        frames.push(f);
        if (f.type === "res.hello" && frames.filter((x) => x.type === "res.hello").length === 1) {
          ws.send(
            JSON.stringify({
              v: 1,
              id: "rc1",
              type: "req.routine.create",
              payload: {
                name: "morning-digest",
                cron: "0 7 * * *",
                prompt_template: "Write the morning digest.",
                notify: "on-approval-only",
                key: "create-key-01",
              },
            }),
          );
        } else if (f.id === "rc1" && (f.type === "res.ok" || f.type === "res.error")) {
          ws.send(JSON.stringify({ v: 1, id: "h2", type: "req.hello", payload: {} }));
        } else if (f.id === "h2" && f.type === "res.hello") {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.onopen = () => ws.send(JSON.stringify({ v: 1, id: "h1", type: "req.hello", payload: {} }));
      ws.onerror = () => reject(new Error("ws error"));
    });
    ws.close();

    const created = frames.find((f) => f.id === "rc1") as { type: string; payload: { routine?: { name: string } } };
    expect(created.type).toBe("res.ok");
    expect(created.payload.routine?.name).toBe("morning-digest");

    const listed = frames.find((f) => f.id === "h2") as {
      payload: { routines: Array<{ name: string }> };
    };
    expect(listed.payload.routines.map((r) => r.name)).toContain("morning-digest");
    expect(listed.payload.routines.map((r) => r.name)).toContain("seeded-sweep");
  });

  test("a due tick starts a job with the routine prompt", async () => {
    const row = scheduler.list().find((r) => r.name === "morning-digest");
    expect(row).toBeDefined();
    await scheduler.tick(row!.id, new Date("2026-08-27T07:00:00.000Z"));
    expect(fired.some((b) => b.includes("morning-digest") && b.includes("Write the morning digest."))).toBe(true);
    const thread = db.query("SELECT id FROM threads WHERE slug = 'routine-morning-digest'").get() as { id: string };
    expect(thread).toBeDefined();
    const msg = db
      .query("SELECT body FROM messages WHERE thread_id = ? AND role = 'op'")
      .get(thread.id) as { body: string };
    expect(msg.body).toContain("[routine] morning-digest fired");
  });
});

describe("boot recovery re-drives model jobs", () => {
  test("recoverGatewayOnBoot calls MasterRuntime.recoverOnBoot for in-flight tasks", async () => {
    const db = openDb(":memory:");
    db.query("INSERT INTO threads (id, slug, title, workspace_path) VALUES ('thread-1','t1','T','/tmp/t1')").run();
    const jobs = new JobRunner(db);

    let i = 0;
    const fetchFn = (async () => {
      const plan = {
        intent: "recover",
        tasks: [{ title: "work it", objective: "do", kind: "actor", success: "done now." }],
      };
      const result = { status: "ok", findings: [], artifacts: [], notes: "recovered run", blockers: [], success_claimed: true };
      const payload = i++ === 0 ? result : result;
      void plan;
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(payload) } }] })}\n\n`),
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    const catalog: Catalog = new Map();
    const deps: RuntimeDeps = {
      db,
      threadsDir: "/tmp/hk-wire-recover",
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
    };
    mkdirSync("/tmp/hk-wire-recover", { recursive: true });
    const rt = new MasterRuntime(deps);
    const jobId = "job-crashed-wire";
    db.query("INSERT INTO jobs (id, thread_id, title, status, created_at) VALUES (?, 'thread-1', 'crashed', 'running', ?)").run(
      jobId,
      new Date().toISOString(),
    );
    db.query("INSERT INTO tasks (id, job_id, idx, title, spec_json, status) VALUES ('task-wire', ?, 0, 'work it', ?, 'running')").run(
      jobId,
      JSON.stringify({ title: "work it", objective: "do", kind: "actor", success: "done now." }),
    );

    const rec = await recoverGatewayOnBoot(jobs, rt);
    expect(rec.model.resumed).toBe(1);
    await Bun.sleep(80);
    expect((rt.getJob(jobId) as { status: string }).status).toBe("done");
  });
});
