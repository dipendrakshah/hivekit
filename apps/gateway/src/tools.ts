/**
 * Live job-bus registration — the gateway composes one ToolBus per job.
 *
 * Web tools need no credentials. X and email factories take vault/env getters
 * and fail closed at execute time when a secret is missing. Site tools
 * register only when a clone is already on disk; their `fs.write` is
 * repo-jailed and must not double-register with the job-dir writer.
 *
 * Irreversible tools keep the bus always-ask floor (`site.push`, `x.post`,
 * `email.send`). This file does not weaken that policy.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ToolBus, ToolDef } from "@hivekit/tools";
import {
  makeEmailTools,
  makeSiteTools,
  makeWebTools,
  makeXTools,
  realImapPoller,
  SiteRepo,
  type SmtpConfig,
  type XCredentials,
} from "@hivekit/connectors";
import type { HivekitConfig } from "./config";
import {
  EMAIL_VAULT,
  readSecret,
  SITE_VAULT,
  X_VAULT,
  type SecretSource,
} from "./credentials";

export interface ToolWireDeps extends SecretSource {
  dataDir?: string;
  connectors?: HivekitConfig["connectors"];
  siteRepo?: SiteRepo | null;
}

function registerNew(bus: ToolBus, defs: Array<ToolDef<unknown>>): void {
  for (const def of defs) {
    if (bus.has(def.name)) continue;
    bus.register(def as never);
  }
}

export async function loadXCredentials(src: SecretSource): Promise<XCredentials | null> {
  const consumer_key = await readSecret(src, X_VAULT.consumer_key, ["X_CONSUMER_KEY", "X_API_KEY"]);
  const consumer_secret = await readSecret(src, X_VAULT.consumer_secret, ["X_CONSUMER_SECRET", "X_API_SECRET"]);
  const access_token_key = await readSecret(src, X_VAULT.access_token_key, [
    "X_ACCESS_TOKEN",
    "X_ACCESS_TOKEN_KEY",
  ]);
  const access_token_secret = await readSecret(src, X_VAULT.access_token_secret, ["X_ACCESS_TOKEN_SECRET"]);
  if (!consumer_key || !consumer_secret || !access_token_key || !access_token_secret) return null;
  return { consumer_key, consumer_secret, access_token_key, access_token_secret };
}

export async function loadEmailAuth(
  src: SecretSource,
): Promise<{ user: string; pass: string } | null> {
  const user = await readSecret(src, EMAIL_VAULT.user, ["EMAIL_USER", "IMAP_USER", "SMTP_USER"]);
  const pass = await readSecret(src, EMAIL_VAULT.app_password, [
    "EMAIL_APP_PASSWORD",
    "EMAIL_PASSWORD",
    "IMAP_PASS",
    "SMTP_PASS",
  ]);
  if (!user || !pass) return null;
  return { user, pass };
}

export async function loadSmtpConfig(
  src: ToolWireDeps,
): Promise<SmtpConfig | null> {
  const auth = await loadEmailAuth(src);
  const host =
    src.connectors?.email?.smtp_host ?? src.env?.SMTP_HOST ?? process.env.SMTP_HOST ?? "";
  if (!auth || !host) return null;
  const port = Number(src.env?.SMTP_PORT ?? process.env.SMTP_PORT ?? "465");
  return {
    host,
    port: Number.isInteger(port) && port > 0 ? port : 465,
    secure: port !== 587,
    username: auth.user,
    password: auth.pass,
    from: auth.user,
  };
}

/** Job-dir `fs.read` / `fs.write` — the fallback when the site connector is off. */
export function jobFsTools(): Array<ToolDef<unknown>> {
  return [
    {
      name: "fs.write",
      kind: "fs",
      inputSchema: z.object({ path: z.string(), content: z.string() }) as never,
      describe: (input: { path?: string }) => ({ title: `write ${input?.path ?? "file"}` }),
      execute: async (input: unknown, ctx: import("@hivekit/tools").ExecutionContext) => {
        const i = input as { path: string; content: string };
        const safe = i.path.replace(/\.\./g, "").replace(/^\/+/, "");
        try {
          const { mkdirSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
          const path = require("node:path") as typeof import("node:path");
          const abs = path.join(ctx.workDir, safe);
          mkdirSync(path.dirname(abs), { recursive: true });
          writeFileSync(abs, i.content);
          return { ok: true, structured: { wrote: safe, bytes: i.content.length } };
        } catch (err) {
          return { ok: false, error: (err as Error).message.slice(0, 200) };
        }
      },
    } as ToolDef<unknown>,
    {
      name: "fs.read",
      kind: "fs",
      inputSchema: z.object({ path: z.string() }) as never,
      execute: async (input: unknown, ctx: import("@hivekit/tools").ExecutionContext) => {
        const i = input as { path: string };
        const { readFileSync, existsSync: exists } = require("node:fs") as typeof import("node:fs");
        const path = require("node:path") as typeof import("node:path");
        try {
          const abs = path.join(ctx.workDir, i.path.replace(/\.\./g, ""));
          return { ok: true, output: readFileSync(abs, "utf8").slice(0, 40_000) };
        } catch (err) {
          void exists;
          return { ok: false, error: (err as Error).message.slice(0, 200) };
        }
      },
    } as ToolDef<unknown>,
  ];
}

/**
 * Register every v1 connector the factories already implement.
 * `extraTools` may have claimed a name first (tests inject fakes); those win.
 */
export function registerGatewayTools(bus: ToolBus, deps: ToolWireDeps, _threadId: string): void {
  void _threadId;
  const src: ToolWireDeps = { ...deps, env: deps.env ?? process.env };

  registerNew(bus, makeWebTools());

  const siteRepo = deps.siteRepo ?? openSiteRepoIfCloned(deps);
  if (siteRepo) {
    registerNew(bus, makeSiteTools(siteRepo));
    registerNew(bus, [siteAwareFsRead(siteRepo)]);
  }

  registerNew(bus, jobFsTools());

  registerNew(
    bus,
    makeXTools({
      getCreds: () => loadXCredentials(src),
    }),
  );

  const imapHost = deps.connectors?.email?.imap_host ?? src.env?.IMAP_HOST ?? process.env.IMAP_HOST;
  registerNew(
    bus,
    makeEmailTools({
      smtp: () => loadSmtpConfig(src),
      poller: imapHost
        ? {
            async poll(folder, opts, onMessage) {
              const auth = await loadEmailAuth(src);
              if (!auth) return 0;
              return realImapPoller({
                host: imapHost,
                auth: { user: auth.user, pass: auth.pass },
                logger: false,
              }).poll(folder, opts, onMessage);
            },
          }
        : undefined,
      imapConfig: imapHost
        ? { host: imapHost, folders: deps.connectors?.email?.folders ?? ["INBOX"] }
        : undefined,
    }),
  );
}

function siteAwareFsRead(repo: SiteRepo): ToolDef<unknown> {
  return {
    name: "fs.read",
    kind: "fs",
    inputSchema: z.object({ path: z.string() }) as never,
    execute: async (input: unknown, ctx: import("@hivekit/tools").ExecutionContext) => {
      const i = input as { path: string };
      const { readFileSync } = require("node:fs") as typeof import("node:fs");
      const path = require("node:path") as typeof import("node:path");
      const rel = i.path.replace(/\.\./g, "").replace(/^\/+/, "");
      try {
        return { ok: true, output: readFileSync(path.join(ctx.workDir, rel), "utf8").slice(0, 40_000) };
      } catch {
        try {
          return { ok: true, output: readFileSync(repo.filePath(rel), "utf8").slice(0, 40_000) };
        } catch (err) {
          return { ok: false, error: (err as Error).message.slice(0, 200) };
        }
      }
    },
  } as ToolDef<unknown>;
}

export function siteCloneDir(dataDir: string): string {
  return join(dataDir, "site");
}

export function openSiteRepoIfCloned(deps: ToolWireDeps): SiteRepo | null {
  const dataDir = deps.dataDir;
  if (!dataDir) return null;
  const cloneDir = siteCloneDir(dataDir);
  if (!existsSync(join(cloneDir, ".git"))) return null;
  return new SiteRepo({
    cloneDir,
    branch: deps.connectors?.site?.branch ?? "main",
  });
}

/**
 * Clone the configured site repo once and, when a deploy key is present,
 * point git at it. Failures are logged and skipped — a hive without a site
 * still serves chat and the other connectors.
 */
export async function ensureSiteClone(opts: {
  dataDir: string;
  connectors?: HivekitConfig["connectors"];
  secrets: SecretSource;
}): Promise<SiteRepo | null> {
  const repoUrl = opts.connectors?.site?.repo;
  const cloneDir = siteCloneDir(opts.dataDir);
  const branch = opts.connectors?.site?.branch ?? "main";
  mkdirSync(opts.dataDir, { recursive: true });

  const key = await readSecret(opts.secrets, SITE_VAULT.deploy_key, ["SITE_DEPLOY_KEY"]);
  let env: Record<string, string> | undefined;
  if (key) {
    const keyPath = join(opts.dataDir, "site_deploy_key");
    writeFileSync(keyPath, key.endsWith("\n") ? key : `${key}\n`, { mode: 0o600 });
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      /* best-effort on platforms that ignore mode */
    }
    env = {
      GIT_SSH_COMMAND: `ssh -i ${keyPath} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`,
    };
  }

  if (!existsSync(join(cloneDir, ".git"))) {
    if (!repoUrl) return null;
    const proc = Bun.spawn(["git", "clone", "--branch", branch, repoUrl, cloneDir], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    const err = await new Response(proc.stderr).text();
    const code = await proc.exited;
    if (code !== 0) {
      console.error(`[boot] site clone skipped: ${err.trim().slice(0, 200)}`);
      return null;
    }
    console.log(`[boot] site clone ready at ${cloneDir}`);
  }

  return new SiteRepo({ cloneDir, branch, env });
}
