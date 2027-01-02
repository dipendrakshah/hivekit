/**
 * User-visible notifications for a closed client.
 *
 * Fires on approval-waiting, job failure, and a finished routine when
 * shouldNotify says so. Push failure is logged and never thrown into the job.
 */
import type { Database } from "bun:sqlite";
import { shouldNotify, type NotifyPolicy } from "@hivekit/routines";
import { dropDeviceToken, listDevices } from "./devices";
import { titleFor, type NotifyKind, type PushPayload, type PushSender } from "./push";

export interface NotifyEvent {
  kind: NotifyKind;
  thread_id: string;
  job_id: string;
  approval_id?: string;
}

export class Notifier {
  constructor(
    private readonly db: Database,
    private readonly sender: PushSender | null,
  ) {}

  /** Fire-and-forget wrapper used by the runtime. */
  emit(event: NotifyEvent): void {
    void this.notify(event).catch((err) => {
      console.error(`[push] ${(err as Error).message.slice(0, 200)}`);
    });
  }

  async notify(event: NotifyEvent): Promise<{ sent: number; skipped: string | null }> {
    if (!this.shouldSend(event)) return { sent: 0, skipped: "policy" };
    const devices = listDevices(this.db);
    if (!this.sender) {
      console.log(`[push] no sender configured; skip ${event.kind}`);
      return { sent: 0, skipped: "unconfigured" };
    }
    if (devices.length === 0) {
      console.log(`[push] no registered devices; skip ${event.kind}`);
      return { sent: 0, skipped: "no-devices" };
    }

    const payload: PushPayload = {
      title: titleFor(event.kind),
      kind: event.kind,
      thread_id: event.thread_id,
      job_id: event.job_id,
      approval_id: event.approval_id,
    };

    let sent = 0;
    for (const device of devices) {
      try {
        const result = await this.sender.send(device, payload);
        if (result.dropToken) dropDeviceToken(this.db, result.dropToken);
        if (result.ok) sent++;
        else console.error(`[push] ${event.kind} to ${device.transport}: ${result.error ?? "failed"}`);
      } catch (err) {
        console.error(`[push] ${event.kind}: ${(err as Error).message.slice(0, 200)}`);
      }
    }
    return { sent, skipped: null };
  }

  shouldSend(event: NotifyEvent): boolean {
    if (event.kind === "approval-waiting" || event.kind === "job-failed") {
      const policy = this.routinePolicyForThread(event.thread_id);
      if (!policy) return true;
      if (event.kind === "job-failed") return true;
      return shouldNotify(policy, "approval-waiting");
    }
    const policy = this.routinePolicyForThread(event.thread_id);
    if (!policy) return false;
    return shouldNotify(policy, "run-done");
  }

  routinePolicyForThread(threadId: string): NotifyPolicy | null {
    const thread = this.db.query("SELECT slug FROM threads WHERE id = ?").get(threadId) as
      | { slug: string }
      | undefined;
    if (!thread?.slug.startsWith("routine-")) return null;
    const rows = this.db.query("SELECT name, notify_policy FROM routines").all() as Array<{
      name: string;
      notify_policy: string;
    }>;
    for (const r of rows) {
      const slug = `routine-${r.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "job"}`;
      if (slug === thread.slug) {
        if (r.notify_policy === "always" || r.notify_policy === "on-approval-only" || r.notify_policy === "silent-until-done") {
          return r.notify_policy;
        }
      }
    }
    return "on-approval-only";
  }
}
