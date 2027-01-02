/**
 * Gateway server — Bun.serve raw, no framework on the hot path (ARCH §1.1).
 *
 * One port (default 8787): static UI at /, healthz, REST auth endpoints,
 * JSON frames over WS at /ws. Zod validation happens exactly here — the WS
 * frame boundary. Keepalive: 25 s ping interval; a pong or any inbound frame
 * counts as activity. A client silent for 60 s (2 missed pongs) is closed.
 */
import type { Database } from "bun:sqlite";
import {
  Frame,
  FrameTypes,
  NotYetImplemented,
  type FrameType,
  type Snapshot,
} from "@hivekit/protocol";
import { z } from "zod";
import type { AuthService } from "./auth";
import { parseCookie } from "./auth";
import { TokenRelay } from "./relay";
import type { JobRunner } from "./jobs";
import type { MasterRuntime } from "./runtime";
import type { Redactor } from "./redact";
import type { RoutineScheduler } from "./scheduler";
import { deleteDevice, deleteDevicesForSession, registerDevice } from "./devices";

const PING_INTERVAL_MS = 25_000;
const IDLE_TIMEOUT_MS = 60_000;

type ErrorCode = "bad_frame" | "unauthorized" | "not_found" | "conflict" | "not_implemented" | "internal";

export interface ServerDeps {
  db: Database;
  auth: AuthService;
  jobs: JobRunner;
  runtime?: MasterRuntime;
  routines?: RoutineScheduler;
  redactor: Redactor;
  publicUrl: string;
  port?: number;
  webRoot?: string; // directory of the built web app; omitted = API-only
  pingIntervalMs?: number;
  idleTimeoutMs?: number;
  allowPrivatePushHosts?: string[];
  onWebhook?: (req: Request) => Promise<Response>;
}

interface WsData {
  lastSeen: number;
}

export function createServer(deps: ServerDeps) {
  const { db, auth, jobs, redactor } = deps;

  const nowIso = () => new Date().toISOString();

  // ------------------------------------------------------------------ snapshot

  function snapshotFor(authMode: "passkey" | "token"): Snapshot {
    const threads = db
      .query("SELECT id, slug, title, created_at FROM threads ORDER BY created_at DESC")
      .all() as Array<{ id: string; slug: string; title: string; created_at: string }>;
    const latestThread = threads[0]?.id ?? null;
    let messages: Snapshot["messages"] = [];
    if (latestThread) {
      const rows = db
        .query(
          "SELECT id, thread_id, role, body, card_json, artifact_refs, created_at FROM messages WHERE thread_id = ? ORDER BY created_at",
        )
        .all(latestThread) as Array<{
        id: string;
        thread_id: string;
        role: string;
        body: string;
        card_json: string | null;
        artifact_refs: string;
        created_at: string;
      }>;
      messages = rows.map((m) => ({
        id: m.id,
        thread_id: m.thread_id,
        role: m.role as Snapshot["messages"][number]["role"],
        body: m.body,
        card: m.card_json ? JSON.parse(m.card_json) : null,
        artifact_refs: JSON.parse(m.artifact_refs) as string[],
        created_at: m.created_at,
      }));
    }
    const jobRows = db
      .query("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 50")
      .all() as Array<{
      id: string;
      thread_id: string;
      title: string;
      status: string;
      master_model: string | null;
      worker_model: string | null;
      usd: number;
      tokens_in: number;
      tokens_out: number;
    }>;
    const routineRows = db
      .query("SELECT id, name, cron, enabled, notify_policy, next_run_at FROM routines")
      .all() as Array<{
      id: string;
      name: string;
      cron: string;
      enabled: number;
      notify_policy: string;
      next_run_at: string | null;
    }>;
    const modelSettings = (
      db.query("SELECT value FROM settings WHERE key = 'models'").get() as { value: string } | undefined
    )?.value;

    const pendingRows = db
      .query(
        `SELECT a.id, a.job_id, a.payload_json, j.thread_id
         FROM approvals a JOIN jobs j ON j.id = a.job_id
         WHERE a.status = 'pending'
         ORDER BY a.created_at`,
      )
      .all() as Array<{ id: string; job_id: string; payload_json: string; thread_id: string }>;
    const pending_approvals = pendingRows.map((row) => {
      let card: unknown = {};
      try {
        const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
        const { receipt_hash: _receipt, ...rest } = parsed;
        void _receipt;
        card = rest;
      } catch {
        card = {};
      }
      return { id: row.id, job_id: row.job_id, thread_id: row.thread_id, card };
    });

    return {
      you: { auth: authMode },
      threads,
      messages,
      jobs: jobRows.map((j) => ({
        id: j.id,
        thread_id: j.thread_id,
        title: j.title,
        status: j.status as Snapshot["jobs"][number]["status"],
        master_model: j.master_model ?? null,
        worker_model: j.worker_model ?? null,
        usd: j.usd ?? 0,
        tokens_in: j.tokens_in ?? 0,
        tokens_out: j.tokens_out ?? 0,
      })),
      routines: routineRows.map((r) => ({
        id: r.id,
        name: r.name,
        cron: r.cron,
        enabled: Boolean(r.enabled),
        notify: r.notify_policy as Snapshot["routines"][number]["notify"],
        next_run_at: r.next_run_at ?? null,
      })),
      pending_approvals,
      models: modelSettings ? JSON.parse(modelSettings) : { master: null, worker: null },
      server_time: nowIso(),
    };
  }

  function insertMessage(
    threadId: string,
    role: "op" | "master" | "worker" | "system",
    body: string,
    card?: unknown,
  ): { id: string; created_at: string } {
    const id = crypto.randomUUID();
    const at = nowIso();
    db.query(
      "INSERT INTO messages (id, thread_id, role, body, card_json, artifact_refs) VALUES (?, ?, ?, ?, ?, '[]')",
    ).run(id, threadId, role, body, card === undefined ? null : JSON.stringify(card));
    return { id, created_at: at };
  }

  function broadcast(event: string, payload: unknown): void {
    const frame = JSON.stringify({ v: 1, type: event, payload });
    for (const [, ws] of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(redactor.apply(frame));
      }
    }
  }

  // --------------------------------------------------------------- WS handling

  const sockets = new Map<number, Bun.ServerWebSocket<WsData>>();
  let nextSocketId = 1;

  function sendError(ws: Bun.ServerWebSocket<WsData>, id: string | null, code: ErrorCode, message: string): void {
    ws.send(
      JSON.stringify({
        v: 1,
        id,
        type: "res.error",
        payload: { code, message: redactor.apply(message) },
      }),
    );
  }

  /** Relay factory: streams master-role text into a message row (≤250 ms flush). */
  function makeRelay(threadId: string): TokenRelay {
    let rowId: string | null = null;
    // `relay` is referenced inside its own sink closures; safe because those
    // callbacks only fire after construction returns.
    const relay = new TokenRelay({
      onChunk(text) {
        // Stream-01 echo: deltas broadcast immediately so clients see live text.
        broadcast("event.thread.delta", { thread_id: threadId, delta: text });
      },
      flush() {
        const text = relay.text;
        if (!rowId && text.length > 0) {
          const m = insertMessage(threadId, "master", text);
          rowId = m.id;
          broadcast("event.thread", {
            message: {
              id: m.id,
              thread_id: threadId,
              role: "master",
              body: text,
              card: null,
              artifact_refs: [],
              created_at: m.created_at,
            },
          });
        } else if (rowId) {
          db.query("UPDATE messages SET body = ? WHERE id = ?").run(text, rowId);
          // Live clients saw the partial body at insert time; the coalesced
          // updates land as an update event so the final text is complete.
          broadcast("event.thread.update", { id: rowId, thread_id: threadId, body: text });
        }
      },
    });
    return relay;
  }

  async function handleFrame(ws: Bun.ServerWebSocket<WsData>, raw: string | Buffer): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      return sendError(ws, null, "bad_frame", "frame is not valid JSON");
    }

    const env = Frame.safeParse(parsed);
    if (!env.success) {
      return sendError(ws, null, "bad_frame", env.error.issues[0]?.message ?? "malformed envelope");
    }
    const frame = env.data;

    if (frame.type.startsWith("event.")) {
      return sendError(ws, frame.id, "bad_frame", "events are server→client only");
    }
    if (!(frame.type in FrameTypes)) {
      return sendError(ws, frame.id, "bad_frame", `unknown frame type ${frame.type}`);
    }
    if ((NotYetImplemented as readonly string[]).includes(frame.type)) {
      return sendError(ws, frame.id, "not_implemented", `${frame.type} lands in a later stream`);
    }

    const schema = FrameTypes[frame.type as FrameType];
    const payload = schema.safeParse(frame.payload);
    if (!payload.success) {
      return sendError(ws, frame.id, "bad_frame", payload.error.issues[0]?.message ?? "bad payload");
    }
    const data = payload.data;

    switch (frame.type) {
      case "req.hello": {
        ws.send(
          JSON.stringify({ v: 1, id: frame.id, type: "res.hello", payload: snapshotFor("passkey") }),
        );
        return;
      }
      case "req.thread.create": {
        const { title } = data as { title: string };
        const id = crypto.randomUUID();
        const slugBase =
          title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) ||
          "thread";
        let slug = slugBase;
        let n = 2;
        while (db.query("SELECT 1 FROM threads WHERE slug = ?").get(slug)) {
          slug = `${slugBase}-${n++}`;
        }
        db.query("INSERT INTO threads (id, slug, title, workspace_path) VALUES (?, ?, ?, ?)").run(
          id,
          slug,
          title,
          `/data/threads/${slug}`,
        );
        ws.send(
          JSON.stringify({
            v: 1,
            id: frame.id,
            type: "res.thread.created",
            payload: { id, slug, title },
          }),
        );
        broadcast("event.threads.changed", {});
        return;
      }
      case "req.chat.send": {
        const { thread_id, body } = data as { thread_id: string; body: string };
        const thread = db.query("SELECT id FROM threads WHERE id = ?").get(thread_id);
        if (!thread) return sendError(ws, frame.id, "not_found", "thread does not exist");
        const msg = insertMessage(thread_id, "op", body);
        broadcast("event.thread", {
          message: {
            id: msg.id,
            thread_id,
            role: "op",
            body,
            card: null,
            artifact_refs: [],
            created_at: msg.created_at,
          },
        });

        if (deps.runtime) {
          void deps.runtime.startJob(thread_id, body);
        } else {
          // Echo stand-in remains for API-only boots without model config.
          jobs.startEchoJob(thread_id, body, () => makeRelay(thread_id));
        }
        ws.send(JSON.stringify({ v: 1, id: frame.id, type: "res.ok", payload: {} }));
        return;
      }
      case "req.job.cancel": {
        const { job_id, key } = data as { job_id: string; key: string };
        const ok = jobs.cancelJob(job_id, key);
        if (!ok) return sendError(ws, frame.id, "conflict", "job not cancellable");
        ws.send(JSON.stringify({ v: 1, id: frame.id, type: "res.ok", payload: {} }));
        return;
      }
      case "req.job.approve": {
        const { approval_id } = data as { approval_id: string };
        if (!deps.runtime) return sendError(ws, frame.id, "not_implemented", "runtime not wired");
        const ok = await deps.runtime.approve(approval_id, "operator");
        if (!ok) return sendError(ws, frame.id, "not_found", "approval not found or already decided");
        ws.send(JSON.stringify({ v: 1, id: frame.id, type: "res.ok", payload: {} }));
        return;
      }
      case "req.job.deny": {
        const { approval_id } = data as { approval_id: string };
        if (!deps.runtime) return sendError(ws, frame.id, "not_implemented", "runtime not wired");
        const ok = await deps.runtime.deny(approval_id, "operator");
        if (!ok) return sendError(ws, frame.id, "not_found", "approval not found or already decided");
        ws.send(JSON.stringify({ v: 1, id: frame.id, type: "res.ok", payload: {} }));
        return;
      }
      case "req.routine.create": {
        if (!deps.routines) return sendError(ws, frame.id, "not_implemented", "routines not wired");
        const payload = data as {
          name: string;
          cron: string;
          prompt_template: string;
          notify: "always" | "on-approval-only" | "silent-until-done";
          key: string;
        };
        try {
          const routine = await deps.routines.create(payload);
          ws.send(JSON.stringify({ v: 1, id: frame.id, type: "res.ok", payload: { routine } }));
          broadcast("event.routines.changed", { routines: deps.routines.list() });
        } catch (err) {
          const code = (err as { code?: string }).code === "conflict" ? "conflict" : "bad_frame";
          return sendError(ws, frame.id, code, (err as Error).message.slice(0, 300));
        }
        return;
      }
      case "req.routine.pause": {
        if (!deps.routines) return sendError(ws, frame.id, "not_implemented", "routines not wired");
        const { routine_id } = data as { routine_id: string };
        const ok = await deps.routines.pause(routine_id);
        if (!ok) return sendError(ws, frame.id, "not_found", "routine does not exist");
        ws.send(JSON.stringify({ v: 1, id: frame.id, type: "res.ok", payload: {} }));
        broadcast("event.routines.changed", { routines: deps.routines.list() });
        return;
      }
      case "req.routine.resume": {
        if (!deps.routines) return sendError(ws, frame.id, "not_implemented", "routines not wired");
        const { routine_id } = data as { routine_id: string };
        const ok = await deps.routines.resume(routine_id);
        if (!ok) return sendError(ws, frame.id, "not_found", "routine does not exist");
        ws.send(JSON.stringify({ v: 1, id: frame.id, type: "res.ok", payload: {} }));
        broadcast("event.routines.changed", { routines: deps.routines.list() });
        return;
      }
      default:
        return sendError(ws, frame.id, "not_implemented", `${frame.type} lands in a later stream`);
    }
  }

  // ------------------------------------------------------------------- server

  const server = Bun.serve<WsData>({
    port: deps.port ?? 8787,
    fetch(req, server) {
      const url = new URL(req.url);

      // CSRF defense-in-depth (cookies are SameSite=Strict already): any
      // state-changing REST call with cross-site signals is refused. Absent
      // headers (curl, same-origin fetch) pass.
      if ((req.method === "POST" || req.method === "DELETE") && url.pathname.startsWith("/api/")) {
        const site = req.headers.get("sec-fetch-site");
        const origin = req.headers.get("origin");
        if (site === "cross-site") return new Response("cross-site refused", { status: 403 });
        if (origin) {
          try {
            if (new URL(origin).host !== url.host) return new Response("cross-origin refused", { status: 403 });
          } catch {
            return new Response("bad origin", { status: 403 });
          }
        }
      }

      if (url.pathname === "/healthz") {
        return new Response("ok", { headers: { "content-type": "text/plain" } });
      }

      // ---- Auth endpoints (REST; everything else is frames).
      if (url.pathname === "/api/auth/state" && req.method === "GET") {
        return Response.json({ has_passkey: auth.hasPasskey() });
      }
      if (url.pathname === "/api/auth/login" && req.method === "POST") {
        return handleLogin(req);
      }
      if (url.pathname === "/api/auth/logout" && req.method === "POST") {
        const token = sessionTokenFrom(req, url);
        if (token) {
          deleteDevicesForSession(db, token);
          auth.logout(token);
        }
        return new Response(null, {
          status: 204,
          headers: { "set-cookie": "hk_session=; Path=/; HttpOnly; Max-Age=0" },
        });
      }

      if (url.pathname === "/api/devices" && req.method === "POST") {
        return handleDeviceRegister(req, url);
      }
      if (url.pathname.startsWith("/api/devices/") && req.method === "DELETE") {
        const token = sessionTokenFrom(req, url);
        if (!token || !auth.validateSession(token)) {
          return new Response("unauthorized", { status: 401 });
        }
        const id = url.pathname.slice("/api/devices/".length);
        if (!id || !deleteDevice(db, id)) return Response.json({ error: "not found" }, { status: 404 });
        return new Response(null, { status: 204 });
      }

      if (url.pathname === "/hooks/webhook" && req.method === "POST") {
        if (!deps.onWebhook) return Response.json({ error: "webhook not configured" }, { status: 404 });
        return deps.onWebhook(req);
      }

      // ---- WebSocket upgrade (session cookie or ?token= for non-browser clients)
      if (url.pathname === "/ws") {
        // WSS origin check: browsers always send Origin on upgrade; a hostile
        // page driving its own WS client is refused. Non-browser clients
        // (no Origin) proceed to token auth.
        const wsOrigin = req.headers.get("origin");
        if (wsOrigin) {
          try {
            if (new URL(wsOrigin).host !== url.host) return new Response("cross-origin ws refused", { status: 403 });
          } catch {
            return new Response("bad origin", { status: 403 });
          }
        }
        const token = parseCookie(req.headers.get("cookie")) ?? url.searchParams.get("token");
        if (!token || !auth.validateSession(token)) {
          return new Response("unauthorized", { status: 401 });
        }
        const ok = server.upgrade(req, { data: { lastSeen: Date.now() } });
        if (!ok) return new Response("upgrade failed", { status: 500 });
        return undefined;
      }

      // ---- Static UI
      if (deps.webRoot) {
        return serveStatic(url.pathname, deps.webRoot);
      }
      return new Response("hivekit gateway\n", { headers: { "content-type": "text/plain" } });
    },

    websocket: {
      open(ws) {
        sockets.set(nextSocketId++, ws);
      },
      message(ws, raw) {
        // Any inbound frame is activity, including a malformed one.
        ws.data.lastSeen = Date.now();
        void handleFrame(ws, raw);
      },
      pong(ws) {
        ws.data.lastSeen = Date.now();
      },
      close(ws) {
        for (const [id, s] of sockets) {
          if (s === ws) sockets.delete(id);
        }
      },
    },

    error(error) {
      console.error(`[gateway] ${redactor.applyToError(error)}`);
      return new Response("internal error", { status: 500 });
    },
  });

  function sessionTokenFrom(req: Request, url: URL): string | null {
    const cookie = parseCookie(req.headers.get("cookie"));
    if (cookie) return cookie;
    const query = url.searchParams.get("token");
    if (query) return query;
    const header = req.headers.get("authorization");
    if (header?.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
    return null;
  }

  async function handleDeviceRegister(req: Request, url: URL): Promise<Response> {
    const token = sessionTokenFrom(req, url);
    if (!token || !auth.validateSession(token)) {
      return new Response("unauthorized", { status: 401 });
    }
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "invalid json" }, { status: 400 });
    }
    const parsed = z
      .object({
        platform: z.string().min(1).max(40),
        transport: z.string().min(1).max(32),
        token: z.string().min(1).max(4096).optional(),
        endpoint: z.string().min(1).max(2048).optional(),
        p256dh: z.string().min(1).max(256).optional(),
        auth: z.string().min(1).max(256).optional(),
        app_instance_id: z.string().min(1).max(128),
      })
      .safeParse(body);
    if (!parsed.success) return Response.json({ error: "invalid payload" }, { status: 400 });
    const result = await registerDevice(db, parsed.data, {
      sessionToken: token,
      allowPrivateHosts: deps.allowPrivatePushHosts,
    });
    if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
    if (parsed.data.token) redactor.register(parsed.data.token);
    return Response.json({ ok: true, id: result.id });
  }

  async function handleLogin(req: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "invalid json" }, { status: 400 });
    }
    const parsed = z.object({ passphrase: z.string().min(1).max(1024) }).safeParse(body);
    if (!parsed.success) return Response.json({ error: "invalid payload" }, { status: 400 });

    const hadPasskey = auth.hasPasskey();
    const result = await auth.login(parsed.data.passphrase, {
      secureCookie: deps.publicUrl.startsWith("https://"),
    });
    if (!result) return Response.json({ error: "invalid credentials" }, { status: 401 });

    // First-login setup: bootstrap token authenticated this request, so the
    // supplied passphrase becomes the owner passkey going forward.
    if (!hadPasskey) {
      await auth.setupPasskey(parsed.data.passphrase);
    }
    return new Response(JSON.stringify({ ok: true }), {
      headers: {
        "content-type": "application/json",
        "set-cookie": result.cookie,
      },
    });
  }

  function serveStatic(pathname: string, root: string): Response {
    const safePath = pathname.replaceAll("..", "");
    const file = Bun.file(`${root}${safePath === "/" || safePath === "" ? "/index.html" : safePath}`);
    return new Response(file);
  }

  const pingIntervalMs = deps.pingIntervalMs ?? PING_INTERVAL_MS;
  const idleTimeoutMs = deps.idleTimeoutMs ?? IDLE_TIMEOUT_MS;

  // Keepalive: ping on the documented interval; a pong or inbound frame
  // refreshes lastSeen. Close only after the documented idle window.
  const keepalive = setInterval(() => {
    const cutoff = Date.now() - idleTimeoutMs;
    for (const [id, ws] of sockets) {
      if (ws.data.lastSeen < cutoff) {
        ws.close(1000, "idle timeout");
        sockets.delete(id);
        continue;
      }
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }, pingIntervalMs);

  return {
    server,
    stop(): void {
      clearInterval(keepalive);
      for (const [, ws] of sockets) ws.close(1001, "shutdown");
      server.stop(true);
    },
    broadcast,
  };
}