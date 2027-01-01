/**
 * In-process routine scheduler — SQLite-backed RoutineEngine + cron timers.
 *
 * Create/list/pause/resume persist in the `routines` table. A tick (or boot
 * catch-up) starts a job on the routine's thread with a synthetic operator
 * message. Event triggers, outbound notify, and check-in loops are out of
 * scope for this wiring.
 */
import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  RoutineEngine,
  nextRunAfter,
  parseCron,
  type RoutineDef,
  type RoutineRecord,
  type StateStore,
} from "@hivekit/routines";
import type { SnapshotRoutine } from "@hivekit/protocol";
import type { JobRunner } from "./jobs";
import type { MasterRuntime } from "./runtime";
import type { HivekitConfig } from "./config";
import type { TokenRelay } from "./relay";

export interface RoutineRow {
  id: string;
  name: string;
  cron: string;
  prompt_template: string;
  connector_scope: string;
  notify_policy: string;
  enabled: number;
  last_run_at: string | null;
  next_run_at: string | null;
}

export function sqliteRoutineStore(db: Database): StateStore {
  return {
    async get(routineId) {
      const row = db.query("SELECT * FROM routines WHERE id = ?").get(routineId) as RoutineRow | undefined;
      return row ? rowToRecord(row) : null;
    },
    async put(rec) {
      db.query(
        `INSERT INTO routines (id, name, cron, prompt_template, notify_policy, enabled, last_run_at, next_run_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           cron = excluded.cron,
           prompt_template = excluded.prompt_template,
           enabled = excluded.enabled,
           last_run_at = excluded.last_run_at,
           next_run_at = excluded.next_run_at`,
      ).run(
        rec.def.id,
        rec.def.name,
        rec.def.cron,
        rec.def.prompt_template,
        "on-approval-only",
        rec.def.enabled ? 1 : 0,
        rec.state.last_run_at,
        rec.state.next_run_at,
      );
    },
  };
}

function rowToRecord(row: RoutineRow): RoutineRecord {
  return {
    def: {
      id: row.id,
      name: row.name,
      cron: row.cron,
      prompt_template: row.prompt_template,
      enabled: Boolean(row.enabled),
    },
    state: { last_run_at: row.last_run_at, next_run_at: row.next_run_at },
    seen_hashes: {},
  };
}

export function listRoutines(db: Database): SnapshotRoutine[] {
  const rows = db
    .query("SELECT id, name, cron, enabled, notify_policy, next_run_at FROM routines ORDER BY name")
    .all() as Array<{
    id: string;
    name: string;
    cron: string;
    enabled: number;
    notify_policy: string;
    next_run_at: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    cron: r.cron,
    enabled: Boolean(r.enabled),
    notify: r.notify_policy as SnapshotRoutine["notify"],
    next_run_at: r.next_run_at ?? null,
  }));
}

export interface SchedulerDeps {
  db: Database;
  jobs: JobRunner;
  runtime?: MasterRuntime;
  seed?: HivekitConfig["routines_seed"];
  now?: () => Date;
  makeRelay?: (threadId: string) => TokenRelay;
  broadcast?: (event: string, payload: unknown) => void;
}

export class RoutineScheduler {
  readonly engine: RoutineEngine;
  readonly store: StateStore;
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #running = new Set<string>();
  #started = false;

  constructor(private readonly deps: SchedulerDeps) {
    this.store = sqliteRoutineStore(deps.db);
    this.engine = new RoutineEngine(this.store, [
      {
        name: "previous-run",
        run: async () => ({ ok: this.#running.size === 0, reason: "previous routine still running" }),
      },
    ]);
  }

  setRuntime(runtime: MasterRuntime | undefined): void {
    this.deps.runtime = runtime;
  }

  setMakeRelay(fn: (threadId: string) => TokenRelay): void {
    this.deps.makeRelay = fn;
  }

  setBroadcast(fn: (event: string, payload: unknown) => void): void {
    this.deps.broadcast = fn;
  }

  now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  list(): SnapshotRoutine[] {
    return listRoutines(this.deps.db);
  }

  async create(input: {
    name: string;
    cron: string;
    prompt_template: string;
    notify: SnapshotRoutine["notify"];
    key: string;
  }): Promise<SnapshotRoutine> {
    parseCron(input.cron);
    const next = nextRunAfter(input.cron, this.now());
    if (!next) throw new Error(`cron ${JSON.stringify(input.cron)} has no next run`);

    const seen = this.deps.db
      .query("SELECT ref_id FROM run_journal WHERE kind = 'routine.create' AND detail_json LIKE ?")
      .get(`%"key":${JSON.stringify(input.key)}%`) as { ref_id: string } | undefined;
    if (seen) {
      const row = this.list().find((r) => r.id === seen.ref_id);
      if (row) return row;
    }

    const existing = this.deps.db.query("SELECT id FROM routines WHERE name = ?").get(input.name) as
      | { id: string }
      | undefined;
    if (existing) throw Object.assign(new Error(`routine ${input.name} already exists`), { code: "conflict" });

    const id = randomUUID();
    this.deps.db
      .query(
        `INSERT INTO routines (id, name, cron, prompt_template, notify_policy, enabled, last_run_at, next_run_at)
         VALUES (?, ?, ?, ?, ?, 1, NULL, ?)`,
      )
      .run(id, input.name, input.cron, input.prompt_template, input.notify, next.toISOString());
    this.deps.db
      .query(
        "INSERT INTO run_journal (kind, ref_id, from_state, to_state, detail_json) VALUES (?, ?, ?, ?, ?)",
      )
      .run("routine.create", id, null, "enabled", JSON.stringify({ key: input.key }));

    this.ensureThread(id, input.name);
    if (this.#started) this.arm(id);
    const created = this.list().find((r) => r.id === id);
    if (!created) throw new Error("routine insert failed");
    return created;
  }

  async pause(routineId: string): Promise<boolean> {
    return this.#setEnabled(routineId, false);
  }

  async resume(routineId: string): Promise<boolean> {
    return this.#setEnabled(routineId, true);
  }

  async #setEnabled(routineId: string, enabled: boolean): Promise<boolean> {
    const row = this.deps.db.query("SELECT id FROM routines WHERE id = ?").get(routineId);
    if (!row) return false;
    const next = enabled ? nextRunAfter(this.defOf(routineId).cron, this.now()) : null;
    this.deps.db
      .query("UPDATE routines SET enabled = ?, next_run_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, next?.toISOString() ?? null, routineId);
    this.clearTimer(routineId);
    if (enabled && this.#started) this.arm(routineId);
    return true;
  }

  seedFromConfig(): void {
    for (const s of this.deps.seed ?? []) {
      const existing = this.deps.db.query("SELECT id FROM routines WHERE name = ?").get(s.name);
      if (existing) continue;
      try {
        parseCron(s.cron);
      } catch (err) {
        console.error(`[boot] skip routine seed ${s.name}: ${(err as Error).message}`);
        continue;
      }
      const id = randomUUID();
      const notify = ["always", "on-approval-only", "silent-until-done"].includes(s.notify)
        ? s.notify
        : "on-approval-only";
      const next = nextRunAfter(s.cron, this.now());
      this.deps.db
        .query(
          `INSERT INTO routines (id, name, cron, prompt_template, notify_policy, enabled, last_run_at, next_run_at)
           VALUES (?, ?, ?, ?, ?, 1, NULL, ?)`,
        )
        .run(id, s.name, s.cron, s.prompt, notify, next?.toISOString() ?? null);
      this.ensureThread(id, s.name);
    }
  }

  async start(): Promise<void> {
    this.seedFromConfig();
    this.#started = true;
    const now = this.now();
    for (const r of this.list()) {
      this.ensureThread(r.id, r.name);
      const def = this.defOf(r.id);
      const decision = await this.engine.reconcileOnBoot(def, now);
      if (decision.run) {
        void this.fire(def, decision.kind === "catchup-late");
      }
      if (r.enabled) this.arm(r.id);
    }
  }

  stop(): void {
    this.#started = false;
    for (const id of [...this.#timers.keys()]) this.clearTimer(id);
  }

  /** Test/diagnostic: evaluate one live tick at `at` without waiting for cron. */
  async tick(routineId: string, at: Date = this.now()): Promise<void> {
    const def = this.defOf(routineId);
    const decision = await this.engine.onTick(def, at);
    if (decision.run) await this.fire(def, false);
  }

  defOf(routineId: string): RoutineDef {
    const row = this.deps.db.query("SELECT * FROM routines WHERE id = ?").get(routineId) as RoutineRow | undefined;
    if (!row) throw new Error(`routine ${routineId} missing`);
    return rowToRecord(row).def;
  }

  ensureThread(routineId: string, name: string): string {
    const slug = `routine-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "job"}`;
    const existing = this.deps.db.query("SELECT id FROM threads WHERE slug = ?").get(slug) as
      | { id: string }
      | undefined;
    if (existing) return existing.id;
    const id = randomUUID();
    this.deps.db
      .query("INSERT INTO threads (id, slug, title, workspace_path) VALUES (?, ?, ?, ?)")
      .run(id, slug, `Routine: ${name}`, `/data/threads/${slug}`);
    void routineId;
    return id;
  }

  arm(routineId: string): void {
    this.clearTimer(routineId);
    const def = this.defOf(routineId);
    if (!def.enabled) return;
    const next = nextRunAfter(def.cron, this.now());
    if (!next) return;
    this.deps.db.query("UPDATE routines SET next_run_at = ? WHERE id = ?").run(next.toISOString(), routineId);
    const delay = Math.max(25, next.getTime() - Date.now());
    const capped = Math.min(delay, 2_147_483_647);
    this.#timers.set(
      routineId,
      setTimeout(() => {
        void this.onTimer(routineId);
      }, capped),
    );
  }

  async onTimer(routineId: string): Promise<void> {
    try {
      const def = this.defOf(routineId);
      // Far-future crons re-arm when the timeout cap fires early.
      const next = nextRunAfter(def.cron, this.now());
      if (next && next.getTime() - Date.now() > 1_000) {
        this.arm(routineId);
        return;
      }
      await this.tick(routineId, this.now());
    } catch (err) {
      console.error(`[routine] tick ${routineId}: ${(err as Error).message}`);
    } finally {
      if (this.#started) {
        try {
          this.arm(routineId);
        } catch {
          /* routine may have been deleted */
        }
      }
    }
  }

  async fire(def: RoutineDef, late: boolean): Promise<void> {
    if (this.#running.has(def.id)) return;
    this.#running.add(def.id);
    const threadId = this.ensureThread(def.id, def.name);
    const body = late
      ? `[routine] ${def.name} fired late\n\n${def.prompt_template}`
      : `[routine] ${def.name} fired\n\n${def.prompt_template}`;
    const msgId = randomUUID();
    const at = this.now().toISOString();
    this.deps.db
      .query("INSERT INTO messages (id, thread_id, role, body, artifact_refs) VALUES (?, ?, 'op', ?, '[]')")
      .run(msgId, threadId, body);
    this.deps.broadcast?.("event.thread", {
      message: {
        id: msgId,
        thread_id: threadId,
        role: "op",
        body,
        card: null,
        artifact_refs: [],
        created_at: at,
      },
    });

    try {
      if (this.deps.runtime) {
        await this.deps.runtime.startJob(threadId, body);
      } else if (this.deps.makeRelay) {
        this.deps.jobs.startEchoJob(threadId, body, () => this.deps.makeRelay!(threadId));
      }
      const next = nextRunAfter(def.cron, this.now());
      await this.engine.markRunComplete(def.id, this.now(), next ?? undefined);
    } catch (err) {
      console.error(`[routine] ${def.name} failed: ${(err as Error).message}`);
    } finally {
      this.#running.delete(def.id);
    }
  }

  clearTimer(routineId: string): void {
    const t = this.#timers.get(routineId);
    if (t) clearTimeout(t);
    this.#timers.delete(routineId);
  }
}
