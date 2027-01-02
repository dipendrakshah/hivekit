/**
 * Gateway entrypoint — wires config, db, vault, auth, jobs, server.
 *
 * Startup is fail-fast: a missing HIVEKIT_TOKEN or HIVEKIT_MASTER_KEY is a
 * clear error naming the variable, never a silent fallback (todo/01).
 */
import { loadConfig } from "./config";
import { openDb } from "./db";
import { Vault } from "./vault";
import { AuthService, SqliteAuthStore } from "./auth";
import { Redactor } from "./redact";
import { JobRunner } from "./jobs";
import { MasterRuntime } from "./runtime";
import { compilePolicy } from "./policy";
import type { Catalog } from "@hivekit/models";
import { ThreadWorkspace } from "./workspace";
import { createServer } from "./server";
import { mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureSiteClone, loadEmailAuth } from "./tools";
import { RoutineScheduler } from "./scheduler";
import { recoverGatewayOnBoot } from "./boot";
import { realImapPoller } from "@hivekit/connectors";
import { Notifier } from "./notify";
import { loadFcmCredential, RoutingPushSender } from "./push";
import { EventTriggers } from "./triggers";
import { CheckinLoop } from "./checkin";
import {
  deriveEnvModels,
  KNOWN_PROVIDER_BASE,
  preloadProviderKeys,
  resolveProviderApiKey,
  resolveRoleFallback,
} from "./models-boot";
import { normalizeProviderBaseUrl } from "@hivekit/models";

function fail(message: string): never {
  console.error(`hivekit: ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const env = process.env;

  let cfg;
  try {
    cfg = loadConfig(env);
  } catch (err) {
    fail(`config error — ${(err as Error).message}`);
  }

  const tokenEnv = cfg.auth.token_env;
  const keyEnv = cfg.auth.vault_key_env;
  const bootstrapToken = env[tokenEnv] ?? "";
  if (!bootstrapToken) {
    fail(`${tokenEnv} is not set. Generate one with \`openssl rand -hex 24\`.`);
  }
  const vaultKey = env[keyEnv] ?? "";
  if (!vaultKey) {
    fail(
      `${keyEnv} is not set. Generate one with \`openssl rand -base64 32\`. ` +
        "There is no plaintext fallback.",
    );
  }

  const dataDir = env.HIVEKIT_DATA ?? "/data";
  try {
    mkdirSync(dataDir, { recursive: true });
  } catch (err) {
    fail(`data dir ${dataDir} is not writable — ${(err as Error).message}`);
  }

  const db = openDb(`${dataDir}/hivekit.db`);

  // Register every secret we hold at the redaction boundary before anything
  // can log it: bootstrap token, vault key; vault entries register on save.
  const redactor = new Redactor();
  redactor.registerMany([bootstrapToken, vaultKey]);

  const vault = new Vault(
    {
      get: (ref) => {
        const row = db.query("SELECT ciphertext FROM vault WHERE ref = ?").get(ref) as
          | { ciphertext: Uint8Array }
          | undefined;
        return row ?? null;
      },
      set: (ref, ct) => {
        db.query(
          "INSERT INTO vault (ref, ciphertext) VALUES (?, ?) ON CONFLICT(ref) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        ).run(ref, ct);
      },
      delete: (ref) => db.query("DELETE FROM vault WHERE ref = ?").run(ref),
    },
    vaultKey,
  );

  const auth = new AuthService(new SqliteAuthStore(db), bootstrapToken);
  const jobs = new JobRunner(db);

  // --- Master runtime (stream 03). Optional: boots API-only without keys.
  const providers = cfg.providers as Record<string, { base_url: string }>;
  for (const [name, base] of Object.entries(KNOWN_PROVIDER_BASE)) {
    if (!providers[name]) continue;
    providers[name] = { base_url: normalizeProviderBaseUrl(name, providers[name]!.base_url || base) };
  }
  const keySources = { vault, env, redactor };
  const envModels = await deriveEnvModels({
    hasConfiguredModels: Boolean(cfg.models.master || cfg.models.worker),
    vault,
    env,
    redactor,
    providers,
  });
  if (envModels) {
    console.log(`[boot] no models in config — deriving master+worker from ${envModels.master.provider} key`);
  }

  // One-key boot: if the master's provider has no key but the worker's does,
  // the master runs on the worker's provider — a hive with one key still thinks.
  const masterCfg = cfg.models.master ?? envModels?.master;
  const workerCfg = cfg.models.worker ?? envModels?.worker;
  const masterFallback = masterCfg ? resolveRoleFallback(masterCfg) : null;
  const workerFallback = workerCfg ? resolveRoleFallback(workerCfg) : null;
  const providerNames = [
    ...Object.keys(providers),
    masterCfg?.provider,
    workerCfg?.provider,
    masterFallback?.provider,
    workerFallback?.provider,
  ].filter((p): p is string => Boolean(p));
  for (const name of providerNames) {
    if (!providers[name] && KNOWN_PROVIDER_BASE[name]) {
      providers[name] = { base_url: KNOWN_PROVIDER_BASE[name]! };
    }
  }
  const providerKeys = await preloadProviderKeys(providerNames, keySources);
  const apiKeyFor = (provider: string): string | null => providerKeys.get(provider) ?? null;
  const masterKey = masterCfg ? await resolveProviderApiKey(masterCfg.provider, keySources) : null;
  const workerKey = workerCfg ? await resolveProviderApiKey(workerCfg.provider, keySources) : null;
  if (masterKey && masterCfg) providerKeys.set(masterCfg.provider, masterKey);
  if (workerKey && workerCfg) providerKeys.set(workerCfg.provider, workerKey);
  const effectiveMaster = masterCfg && masterKey ? masterCfg : workerCfg;
  if (effectiveMaster !== masterCfg && effectiveMaster)
    console.log("[boot] no key for master provider — master riding the worker's provider");
  const hasModels = Boolean(effectiveMaster && workerCfg && (masterKey || workerKey));
  const catalog: Catalog = new Map();
  const threadsDir = cfg.threads_dir === "/data/threads" && env.HIVEKIT_DATA
    ? `${env.HIVEKIT_DATA}/threads`
    : cfg.threads_dir;

  const secrets = { vault, env, redactor };
  const siteRepo = await ensureSiteClone({ dataDir, connectors: cfg.connectors, secrets });
  if (siteRepo) console.log(`[boot] site connector clone ready`);

  let runtime: MasterRuntime | undefined;
  if (hasModels) {
    runtime = new MasterRuntime({
      db,
      threadsDir,
      connectors: {
        vault,
        env,
        redactor,
        dataDir,
        connectors: cfg.connectors,
        siteRepo,
      },
      siteRepo,
      models: {
        master: {
          provider: effectiveMaster!.provider as never,
          model: effectiveMaster!.model,
          fallback: masterFallback && effectiveMaster === masterCfg ? masterFallback.model : undefined,
          fallbackProvider: masterFallback && effectiveMaster === masterCfg ? masterFallback.provider : undefined,
          temperature: effectiveMaster!.temperature,
          max_tokens: effectiveMaster!.max_tokens,
          timeout_ms: effectiveMaster!.timeout_ms,
        },
        worker: {
          provider: workerCfg!.provider as never,
          model: workerCfg!.model,
          fallback: workerFallback?.model,
          fallbackProvider: workerFallback?.provider,
          temperature: workerCfg!.temperature,
          max_tokens: workerCfg!.max_tokens,
          timeout_ms: workerCfg!.timeout_ms,
        },
      },
      providers,
      apiKeyFor,
      catalog,
      limits: cfg.limits,
      capabilityTtlMs: (cfg.capability_probe_ttl_days ?? 14) * 86_400_000,
      capabilityProbeTimeoutMs: cfg.capability_probe_timeout_ms,
      policyOverrides: compilePolicy({
        mode: cfg.policy.mode,
        always_ask: cfg.policy.always_ask,
        exec_allowlist: cfg.policy.exec_allowlist,
      }).overrides,
      broadcast: () => {}, // re-wired below via runtime.setBroadcaster, same pattern as jobs
      memoryBlockFor: (threadId) => {
        try {
          const slug = db.query("SELECT slug FROM threads WHERE id = ?").get(threadId) as { slug: string } | undefined;
          if (!slug) return "";
          const { MemoryStore, assemble, recordRetrievals } = require("@hivekit/memory") as typeof import("@hivekit/memory");
          const store = new MemoryStore(`${threadsDir}/${slug.slug}`, cfg.memory);
          const a = assemble(store.load(), { scope: {}, jobId: "prompt", run: 0 }, store.config());
          recordRetrievals(store, a, { scope: {}, jobId: "prompt", run: 0 });
          return a.promptBlock;
        } catch { return ""; }
      },
      instructionsFor: (threadId) => {
        try {
          const slug = db.query("SELECT slug FROM threads WHERE id = ?").get(threadId) as { slug: string } | undefined;
          if (!slug) return "";
          return new ThreadWorkspace(threadsDir, slug.slug).readInstructions();
        } catch { return ""; }
      },
      onDelta: () => {}, // re-wired below via runtime.setOnDelta, straight to event.thread.delta
      fetchFn: undefined,
    });
    void apiKeyFor; void hasModels;
  }

  const scheduler = new RoutineScheduler({
    db,
    jobs,
    runtime,
    seed: cfg.routines_seed,
  });

  const fcm = loadFcmCredential(env);
  if (fcm) {
    redactor.register(fcm.private_key);
    console.log("[boot] FCM sender configured");
  }
  const ntfyUrl = cfg.push.ntfy_url ?? env.NTFY_URL ?? null;
  const ntfyToken = env.NTFY_TOKEN ?? null;
  if (ntfyToken) redactor.register(ntfyToken);
  if (ntfyUrl) console.log("[boot] HTTP push endpoint configured");
  const pushSender = new RoutingPushSender({ fcm, ntfyUrl, ntfyToken });
  if (!fcm && !ntfyUrl) {
    console.log("[boot] no FCM credential or ntfy URL; device-registered HTTP endpoints still send, otherwise skip");
  }
  const notifier = new Notifier(db, pushSender);
  runtime?.setOnNotify((event) => notifier.emit(event));

  const webhookSecret = env.HIVEKIT_WEBHOOK_SECRET?.trim() || null;
  if (webhookSecret) redactor.register(webhookSecret);

  const imapHost = cfg.connectors.email?.imap_host ?? env.IMAP_HOST ?? "";
  const emailAuth = await loadEmailAuth(secrets);
  const mailPoller =
    imapHost && emailAuth
      ? realImapPoller({ host: imapHost, auth: { user: emailAuth.user, pass: emailAuth.pass }, logger: false })
      : null;
  if (mailPoller) console.log("[boot] IMAP poller ready");

  const allowPrivatePushHosts = [...cfg.push.allow_private_hosts];
  if (ntfyUrl) {
    try {
      allowPrivatePushHosts.push(new URL(ntfyUrl).hostname);
    } catch {
      /* ignore bad operator URL; sender will fail later */
    }
  }

  let triggers: EventTriggers | undefined;
  const gw = createServer({
    db,
    auth,
    jobs,
    runtime,
    routines: scheduler,
    redactor,
    publicUrl: cfg.server.public_url,
    port: cfg.server.port,
    allowPrivatePushHosts,
    onWebhook: (req) => {
      if (!triggers) return Promise.resolve(Response.json({ error: "webhook not ready" }, { status: 503 }));
      return triggers.handleWebhook(req);
    },
    // Serve the built UI by default (container: /app/dist/web). An explicit
    // HIVEKIT_WEB_ROOT overrides; missing dir → API-only, same as before.
    webRoot:
      env.HIVEKIT_WEB_ROOT ??
      (existsSync(join(dirname(import.meta.path), "web", "index.html"))
        ? join(dirname(import.meta.path), "web")
        : undefined),
  });

  // Broadcast to the live socket set — set explicitly, no private-field cast.
  jobs.setBroadcaster(gw.broadcast);
  if (runtime) {
    runtime.setBroadcaster(gw.broadcast);
    // Live-typing effect only; the authoritative row lands via insertSystem's
    // own broadcast once text is final — this never touches message storage.
    runtime.setOnDelta((threadId, text) => gw.broadcast("event.thread.delta", { thread_id: threadId, delta: text }));
  }

  const recovered = await recoverGatewayOnBoot(jobs, runtime);
  if (recovered.echo.resumed > 0) {
    console.log(`[boot] resumed ${recovered.echo.resumed} interrupted job(s) from the run journal`);
  }
  if (recovered.model.resumed > 0) {
    console.log(`[boot] re-drove ${recovered.model.resumed} in-flight model job(s)`);
  }

  scheduler.setBroadcast(gw.broadcast);
  if (!runtime) {
    const { TokenRelay } = await import("./relay");
    scheduler.setMakeRelay((threadId) => {
      let rowId: string | null = null;
      const relay = new TokenRelay({
        onChunk(text) {
          gw.broadcast("event.thread.delta", { thread_id: threadId, delta: text });
        },
        flush() {
          const text = relay.text;
          if (!rowId && text.length > 0) {
            const id = crypto.randomUUID();
            const created_at = new Date().toISOString();
            db.query(
              "INSERT INTO messages (id, thread_id, role, body, artifact_refs) VALUES (?, ?, 'master', ?, '[]')",
            ).run(id, threadId, text);
            rowId = id;
            gw.broadcast("event.thread", {
              message: {
                id,
                thread_id: threadId,
                role: "master",
                body: text,
                card: null,
                artifact_refs: [],
                created_at,
              },
            });
          } else if (rowId) {
            db.query("UPDATE messages SET body = ? WHERE id = ?").run(text, rowId);
            gw.broadcast("event.thread.update", { id: rowId, thread_id: threadId, body: text });
          }
        },
      });
      return relay;
    });
  }
  await scheduler.start();
  console.log(`[boot] routine scheduler started (${scheduler.list().length} routine(s))`);

  const startTriggeredJob = async (threadId: string, body: string) => {
    if (runtime) {
      await runtime.startJob(threadId, body);
      return;
    }
    jobs.startEchoJob(threadId, body, () => {
      // API-only boot: reuse the same echo stand-in as chat.
      const { TokenRelay } = require("./relay") as typeof import("./relay");
      let rowId: string | null = null;
      const relay = new TokenRelay({
        onChunk(text) {
          gw.broadcast("event.thread.delta", { thread_id: threadId, delta: text });
        },
        flush() {
          const text = relay.text;
          if (!rowId && text.length > 0) {
            const id = crypto.randomUUID();
            const created_at = new Date().toISOString();
            db.query(
              "INSERT INTO messages (id, thread_id, role, body, artifact_refs) VALUES (?, ?, 'master', ?, '[]')",
            ).run(id, threadId, text);
            rowId = id;
            gw.broadcast("event.thread", {
              message: {
                id,
                thread_id: threadId,
                role: "master",
                body: text,
                card: null,
                artifact_refs: [],
                created_at,
              },
            });
          } else if (rowId) {
            db.query("UPDATE messages SET body = ? WHERE id = ?").run(text, rowId);
            gw.broadcast("event.thread.update", { id: rowId, thread_id: threadId, body: text });
          }
        },
      });
      return relay;
    });
  };

  triggers = new EventTriggers({
    db,
    webhookSecret,
    poller: mailPoller,
    folders: cfg.connectors.email?.folders ?? ["INBOX"],
    imapPollMs: cfg.triggers.imap_poll_ms,
    startJob: startTriggeredJob,
    broadcast: gw.broadcast,
  });
  triggers.start();
  if (webhookSecret) console.log("[boot] authenticated webhook ready at POST /hooks/webhook");
  else console.log("[boot] webhook secret not set; POST /hooks/webhook is disabled");

  const checkin = new CheckinLoop({
    db,
    poller: mailPoller,
    folders: cfg.connectors.email?.folders ?? ["INBOX"],
    intervalMs: cfg.checkin.interval_ms,
    broadcast: gw.broadcast,
  });
  checkin.start();
  if (mailPoller) console.log("[boot] check-in loop started");

  console.log(`[boot] hivekit gateway listening on :${cfg.server.port}`);
  console.log(`[boot] data dir ${dataDir}; threads dir ${cfg.threads_dir}`);

  const shutdown = (sig: string) => {
    console.log(`[shutdown] ${sig} received; closing cleanly`);
    scheduler.stop();
    triggers?.stop();
    checkin.stop();
    gw.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main();