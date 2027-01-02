/**
 * Device registration for closed-client push.
 *
 * One row per app instance. A later register with the same app_instance_id
 * replaces the token/endpoint. Logout deletes rows bound to that session.
 */
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Database } from "bun:sqlite";
import { isForbiddenIp } from "@hivekit/connectors";
import { hashToken } from "./auth";

export const DEVICE_TRANSPORTS = ["fcm", "ntfy", "unifiedpush", "http"] as const;
export type DeviceTransport = (typeof DEVICE_TRANSPORTS)[number];

export interface DeviceRow {
  id: string;
  platform: string;
  transport: DeviceTransport;
  token: string | null;
  endpoint: string | null;
  p256dh: string | null;
  auth_secret: string | null;
  app_instance_id: string;
  session_token_hash: string | null;
  updated_at: string;
}

export interface DeviceRegisterInput {
  platform: string;
  transport: string;
  token?: string;
  endpoint?: string;
  p256dh?: string;
  auth?: string;
  app_instance_id: string;
}

export function listDevices(db: Database): DeviceRow[] {
  return db.query("SELECT * FROM devices").all() as DeviceRow[];
}

export function deleteDevicesForSession(db: Database, sessionToken: string): number {
  const hash = hashToken(sessionToken);
  const before = db.query("SELECT COUNT(*) AS n FROM devices WHERE session_token_hash = ?").get(hash) as {
    n: number;
  };
  db.query("DELETE FROM devices WHERE session_token_hash = ?").run(hash);
  return before.n;
}

export function deleteDevice(db: Database, id: string): boolean {
  const row = db.query("SELECT id FROM devices WHERE id = ?").get(id);
  if (!row) return false;
  db.query("DELETE FROM devices WHERE id = ?").run(id);
  return true;
}

export function dropDeviceToken(db: Database, token: string): void {
  db.query("DELETE FROM devices WHERE token = ?").run(token);
}

export async function registerDevice(
  db: Database,
  input: DeviceRegisterInput,
  opts: { sessionToken: string; allowPrivateHosts?: string[] },
): Promise<{ ok: true; id: string } | { ok: false; error: string; status: number }> {
  const platform = input.platform.trim().slice(0, 40);
  const appInstanceId = input.app_instance_id.trim().slice(0, 128);
  if (!platform || !appInstanceId) {
    return { ok: false, error: "platform and app_instance_id are required", status: 400 };
  }
  if (!(DEVICE_TRANSPORTS as readonly string[]).includes(input.transport)) {
    return { ok: false, error: "transport must be fcm, ntfy, unifiedpush, or http", status: 400 };
  }
  const transport = input.transport as DeviceTransport;
  const token = input.token?.trim() || null;
  const endpoint = input.endpoint?.trim() || null;
  if (transport === "fcm" && !token) {
    return { ok: false, error: "fcm registration requires token", status: 400 };
  }
  if (transport !== "fcm" && !endpoint) {
    return { ok: false, error: `${transport} registration requires endpoint`, status: 400 };
  }
  if (endpoint) {
    const allowed = await endpointAllowed(endpoint, opts.allowPrivateHosts ?? []);
    if (!allowed.ok) return { ok: false, error: allowed.error, status: 400 };
  }

  const existing = db
    .query("SELECT id FROM devices WHERE app_instance_id = ?")
    .get(appInstanceId) as { id: string } | undefined;
  const id = existing?.id ?? randomUUID();
  const now = new Date().toISOString();
  db.query(
    `INSERT INTO devices (id, platform, transport, token, endpoint, p256dh, auth_secret, app_instance_id, session_token_hash, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(app_instance_id) DO UPDATE SET
       platform = excluded.platform,
       transport = excluded.transport,
       token = excluded.token,
       endpoint = excluded.endpoint,
       p256dh = excluded.p256dh,
       auth_secret = excluded.auth_secret,
       session_token_hash = excluded.session_token_hash,
       updated_at = excluded.updated_at`,
  ).run(
    id,
    platform,
    transport,
    token,
    endpoint,
    input.p256dh?.trim() || null,
    input.auth?.trim() || null,
    appInstanceId,
    hashToken(opts.sessionToken),
    now,
  );
  return { ok: true, id };
}

async function endpointAllowed(
  raw: string,
  allowPrivateHosts: string[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "endpoint is not a valid URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, error: "endpoint must be http(s)" };
  }
  if (url.username || url.password) {
    return { ok: false, error: "endpoint must not embed credentials" };
  }
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (allowPrivateHosts.map((h) => h.toLowerCase()).includes(host)) return { ok: true };
  try {
    if (isIP(host)) {
      if (isForbiddenIp(host)) return { ok: false, error: "endpoint resolves to a non-global address" };
      return { ok: true };
    }
    const addrs = await lookup(host, { all: true });
    if (addrs.length === 0) return { ok: false, error: "endpoint host did not resolve" };
    for (const a of addrs) {
      if (isForbiddenIp(a.address) && !allowPrivateHosts.map((h) => h.toLowerCase()).includes(host)) {
        return { ok: false, error: "endpoint resolves to a non-global address" };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, error: "endpoint host did not resolve" };
  }
}
