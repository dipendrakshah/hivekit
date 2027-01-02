/**
 * Closed-client push senders.
 *
 * FCM HTTP v1 when a service-account credential is configured. ntfy / generic
 * HTTP when a self-hosted endpoint is configured. UnifiedPush uses RFC 8291
 * Web Push when the device registered p256dh+auth keys. None of these block
 * the job: callers log failures and continue.
 *
 * Payload is a short title plus ids. Diffs, mail bodies, and secrets never
 * go on the push pipe.
 */
import { createCipheriv, createECDH, createHmac, createSign, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DeviceRow } from "./devices";

export type NotifyKind = "approval-waiting" | "job-failed" | "run-done";

export interface PushPayload {
  title: string;
  kind: NotifyKind;
  thread_id: string;
  job_id: string;
  approval_id?: string;
}

export interface PushResult {
  ok: boolean;
  dropToken?: string;
  error?: string;
}

export interface PushSender {
  send(device: DeviceRow, payload: PushPayload): Promise<PushResult>;
}

export interface FcmServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

export interface PushConfig {
  fcm?: FcmServiceAccount | null;
  ntfyUrl?: string | null;
  ntfyToken?: string | null;
  fetchFn?: typeof fetch;
}

export function titleFor(kind: NotifyKind): string {
  switch (kind) {
    case "approval-waiting":
      return "Approval needed";
    case "job-failed":
      return "Job failed";
    case "run-done":
      return "Routine finished";
  }
}

/** Visible body is the same short title. Ids travel in data, never a diff or mail body. */
export function visibleBody(payload: PushPayload): string {
  return payload.title;
}

export function loadFcmCredential(env: NodeJS.ProcessEnv = process.env): FcmServiceAccount | null {
  const raw = env.FCM_SERVICE_ACCOUNT_JSON?.trim();
  if (raw) return parseServiceAccount(raw);
  const path = env.GOOGLE_APPLICATION_CREDENTIALS?.trim() || env.FCM_SERVICE_ACCOUNT_FILE?.trim();
  if (!path) return null;
  try {
    return parseServiceAccount(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function parseServiceAccount(raw: string): FcmServiceAccount | null {
  try {
    const parsed = JSON.parse(raw) as Partial<FcmServiceAccount>;
    if (!parsed.client_email || !parsed.private_key || !parsed.project_id) return null;
    return {
      project_id: parsed.project_id,
      client_email: parsed.client_email,
      private_key: parsed.private_key,
    };
  } catch {
    return null;
  }
}

export function dataFields(payload: PushPayload): Record<string, string> {
  const data: Record<string, string> = {
    kind: payload.kind,
    thread_id: payload.thread_id,
    job_id: payload.job_id,
  };
  if (payload.approval_id) data.approval_id = payload.approval_id;
  return data;
}

export class RoutingPushSender implements PushSender {
  #fcmToken: { value: string; exp: number } | null = null;

  constructor(private readonly cfg: PushConfig) {}

  configured(): boolean {
    return Boolean(this.cfg.fcm || this.cfg.ntfyUrl);
  }

  async send(device: DeviceRow, payload: PushPayload): Promise<PushResult> {
    try {
      if (device.transport === "fcm") {
        if (!this.cfg.fcm) {
          console.log("[push] FCM credential not configured; skip");
          return { ok: false, error: "fcm not configured" };
        }
        return await this.#sendFcm(device, payload);
      }
      if (device.transport === "unifiedpush" && device.endpoint && device.p256dh && device.auth_secret) {
        return await this.#sendUnifiedPush(device, payload);
      }
      const endpoint = device.endpoint || this.cfg.ntfyUrl;
      if (!endpoint) {
        console.log("[push] no ntfy/HTTP endpoint configured; skip");
        return { ok: false, error: "http push not configured" };
      }
      return await this.#sendNtfy(endpoint, payload);
    } catch (err) {
      return { ok: false, error: (err as Error).message.slice(0, 200) };
    }
  }

  async #sendFcm(device: DeviceRow, payload: PushPayload): Promise<PushResult> {
    const sa = this.cfg.fcm!;
    const access = await this.#fcmAccessToken(sa);
    const fetchFn = this.cfg.fetchFn ?? fetch;
    const res = await fetchFn(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${access}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: {
          token: device.token,
          notification: { title: payload.title, body: visibleBody(payload) },
          data: dataFields(payload),
          android: {
            priority: "HIGH",
            ttl: "86400s",
            notification: { tag: payload.approval_id ?? payload.job_id },
          },
        },
      }),
    });
    if (res.ok) return { ok: true };
    const text = await res.text();
    const drop = /UNREGISTERED|NOT_FOUND|INVALID_ARGUMENT/i.test(text) ? device.token ?? undefined : undefined;
    return { ok: false, dropToken: drop, error: `fcm ${res.status}` };
  }

  async #fcmAccessToken(sa: FcmServiceAccount): Promise<string> {
    if (this.#fcmToken && this.#fcmToken.exp > Date.now() + 60_000) return this.#fcmToken.value;
    const jwt = mintServiceAccountJwt(sa);
    const fetchFn = this.cfg.fetchFn ?? fetch;
    const res = await fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${encodeURIComponent(jwt)}`,
    });
    if (!res.ok) throw new Error(`fcm token exchange ${res.status}`);
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new Error("fcm token exchange missing access_token");
    this.#fcmToken = {
      value: json.access_token,
      exp: Date.now() + (json.expires_in ?? 3600) * 1000,
    };
    return json.access_token;
  }

  async #sendNtfy(endpoint: string, payload: PushPayload): Promise<PushResult> {
    const fetchFn = this.cfg.fetchFn ?? fetch;
    const headers: Record<string, string> = {
      Title: payload.title,
      Priority: payload.kind === "approval-waiting" ? "high" : "default",
      Tags: "hivekit",
    };
    if (this.cfg.ntfyToken) headers.Authorization = `Bearer ${this.cfg.ntfyToken}`;
    const ids = dataFields(payload);
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: `${visibleBody(payload)}\n${Object.entries(ids)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")}`,
    });
    if (!res.ok) return { ok: false, error: `ntfy ${res.status}` };
    return { ok: true };
  }

  async #sendUnifiedPush(device: DeviceRow, payload: PushPayload): Promise<PushResult> {
    const fetchFn = this.cfg.fetchFn ?? fetch;
    const body = encryptWebPush(
      JSON.stringify({ title: payload.title, ...dataFields(payload) }),
      device.p256dh!,
      device.auth_secret!,
    );
    const res = await fetchFn(device.endpoint!, {
      method: "POST",
      headers: {
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: "86400",
        urgency: payload.kind === "approval-waiting" ? "high" : "normal",
      },
      body,
    });
    if (res.status === 404 || res.status === 410) {
      return { ok: false, error: `unifiedpush ${res.status}` };
    }
    if (!res.ok) return { ok: false, error: `unifiedpush ${res.status}` };
    return { ok: true };
  }
}

export function mintServiceAccountJwt(sa: FcmServiceAccount, nowSec = Math.floor(Date.now() / 1000)): string {
  const header = b64url(Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claim = b64url(
    Buffer.from(
      JSON.stringify({
        iss: sa.client_email,
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: "https://oauth2.googleapis.com/token",
        iat: nowSec,
        exp: nowSec + 3600,
      }),
    ),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claim}`);
  const sig = signer.sign(sa.private_key);
  return `${header}.${claim}.${b64url(sig)}`;
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function hmac(key: Buffer, data: Buffer | string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/** RFC 8291 aes128gcm Web Push body (salt || rs || idlen || as_public || ciphertext). */
export function encryptWebPush(plaintext: string, p256dh: string, auth: string): Buffer {
  const uaPublic = Buffer.from(p256dh, "base64url");
  const authSecret = Buffer.from(auth, "base64url");
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = randomBytes(16);

  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);

  const padded = Buffer.concat([Buffer.from(plaintext, "utf8"), Buffer.from([2])]);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, encrypted]);
}

export class FakePushSender implements PushSender {
  readonly sent: Array<{ device: DeviceRow; payload: PushPayload }> = [];
  failNext = false;

  async send(device: DeviceRow, payload: PushPayload): Promise<PushResult> {
    if (this.failNext) {
      this.failNext = false;
      return { ok: false, error: "fake failure" };
    }
    this.sent.push({ device, payload });
    return { ok: true };
  }
}
