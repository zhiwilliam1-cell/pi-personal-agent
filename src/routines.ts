import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { Cron } from "croner";
import { resolveModel } from "./catalog.ts";
import { enqueue } from "./mailbox.ts";
import { insertJob } from "./tasks.ts";

export type Routine = {
  action: string; name?: string; cron?: string; every?: string; note?: string;
  child?: string; model?: string; thinking?: string; run?: string; timeout?: string;
};
const local = { channel: "local", thread: "" };
export function duration(value: string) {
  const match = /^([1-9]\d*)(s|m|h|d)$/.exec(value);
  const ms = match && Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]]!);
  if (!ms || ms > 365 * 86400000) throw Error("时长需为 1s 至 365d 的整数时长");
  return ms;
}
function calendar(expr: string) {
  if (expr.length > 128 || expr.trim().split(/\s+/).length !== 5) throw Error("请填写五段 Cron");
  const cron = new Cron(expr, { paused: true });
  return (after: number) => {
    const next = cron.nextRun(new Date(after))?.getTime();
    if (!next || next <= after) throw Error("Cron 没有下次执行时间");
    return next;
  };
}
export function timing(spec: Routine, now: number, due?: number) {
  if ((spec.every === undefined) === (spec.cron === undefined)) throw Error("请选择一种周期");
  if (spec.every !== undefined) {
    const ms = duration(spec.every);
    return { next: now + ms, times: due === undefined ? 0 : Math.min(1000, 1 + Math.floor((now - due) / ms)) };
  }
  const next = calendar(spec.cron!);
  let times = 0;
  if (due !== undefined) {
    for (let at = due; at <= now; at = next(at)) if (++times === 1000) break;
  }
  return { next: next(now), times };
}

export function setup(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS routines(name TEXT PRIMARY KEY, version TEXT, spec TEXT, due INTEGER, failing INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS routine_runs(id TEXT PRIMARY KEY, name TEXT, version TEXT, due INTEGER,
      times INTEGER, started INTEGER, ended INTEGER, state TEXT, code INTEGER, tail TEXT, kind TEXT);
    CREATE INDEX IF NOT EXISTS routine_history ON routine_runs(name,started);
    CREATE INDEX IF NOT EXISTS unfinished ON routine_runs(ended);
  `);
}

function atomic<T>(db: DatabaseSync, fn: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function manage(db: DatabaseSync, spec: Routine, demo: boolean, owner?: typeof local, now = Date.now()) {
  return atomic(db, () => {
    const { action, name, note, child, run, timeout, model, thinking } = spec;
    if (action === "list") {
      return db.prepare("SELECT * FROM routines ORDER BY due").all().flatMap(row => {
        const config = JSON.parse(String(row.spec));
        if (owner && config.run) return [];
        const last = db.prepare("SELECT * FROM routine_runs WHERE version=? ORDER BY started DESC LIMIT 1").get(row.version);
        const skipped = db.prepare("SELECT count(*) AS n FROM routine_runs WHERE version=? AND state='skipped'").get(row.version);
        return [{ ...config, due: row.due, last, skipped: skipped?.n }];
      });
    }
    if (!name || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw Error("周期任务名称无效");
    if (owner && (run !== undefined || db.prepare("SELECT 1 FROM routines WHERE name=? AND json_extract(spec,'$.run') IS NOT NULL").get(name)))
      throw Error("本地命令仅允许终端管理");
    if (action === "remove") return { removed: db.prepare("DELETE FROM routines WHERE name=?").run(name).changes };
    const payload = [note, child, run].filter(x => x !== undefined);
    if (action !== "add" || payload.length !== 1 || !payload[0]?.trim() || payload[0].length > 15000 ||
        payload[0].includes("\0")) throw Error("请选择一项有效任务内容");
    if (!child && (model !== undefined || thinking !== undefined)) throw Error("只有子任务能指定模型");
    if (model !== undefined) resolveModel(model, false, !demo);
    if (thinking !== undefined && !["off","minimal","low","medium","high","xhigh","max"].includes(thinking))
      throw Error("思考级别无效");
    if (timeout !== undefined && (!run || duration(timeout) > 86400000)) throw Error("命令超时上限为一天");
    const { next } = timing(spec, now);
    const target = owner ? { channel: owner.channel, thread: owner.thread } : local;
    db.prepare("INSERT OR REPLACE INTO routines(name,version,spec,due) VALUES(?,?,?,?)")
      .run(name, randomUUID(), JSON.stringify({ ...spec, ...target }), next);
    return { name, next };
  });
}

export function scheduler(db: DatabaseSync, workspace: string) {
  setup(db);
  const active = new Map<string, () => void>();
  function finish(id: string, ok: boolean, tail: string, code: number | null, now: number) {
    const row = db.prepare("SELECT * FROM routine_runs WHERE id=? AND ended IS NULL").get(id);
    if (!row) return;
    db.prepare("UPDATE routine_runs SET state=?,ended=?,tail=?,code=? WHERE id=?")
      .run(ok ? "done" : "failed", now, tail.slice(-2000), code, id);
    const config = db.prepare("UPDATE routines SET failing=? WHERE version=? AND failing!=? RETURNING spec")
      .get(Number(!ok), row.version, Number(!ok));
    if (!ok && config) {
      const { channel, thread } = JSON.parse(String(config.spec));
      enqueue(db, { channel, thread, ts: "", id: "wake:failure:" + id, reason: "patrol",
        text: "Scheduled check: " + row.name + " failed. Ask the owner to inspect the routine locally." }, now);
    }
  }
  function launch(id: string, spec: Routine, due: number, times: number) {
    const windows = process.platform === "win32";
    const child = spawn(spec.run!, {
      cwd: workspace, shell: true, detached: !windows, stdio: ["ignore","pipe","pipe"],
      env: { ...process.env, PI_FROM: spec.name, PI_DUE: new Date(due).toISOString(), PI_DUE_TIMES: String(times) },
    });
    let tail = "";
    for (const pipe of [child.stdout, child.stderr]) pipe.setEncoding("utf8").on("data", data => {
      tail = (tail + data).slice(-2000);
    });
    function end(code: number | null, reason = "") {
      if (!active.delete(id)) return;
      clearTimeout(timer);
      atomic(db, () => finish(id, code === 0, tail + reason, code, Date.now()));
    }
    function stop(reason: string) {
      if (child.pid) {
        if (windows) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => child.kill());
        else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill(); }
      }
      end(null, reason);
    }
    const timer = setTimeout(() => stop(" timeout"), duration(spec.timeout ?? "10m"));
    active.set(id, () => stop(" interrupted"));
    child.once("error", () => end(null, " spawn failed"));
    child.once("close", code => end(code));
  }
  function tick(now = Date.now()) {
    const commands = atomic(db, () => {
      const pending: Array<() => void> = [];
      for (const row of db.prepare("SELECT id,kind FROM routine_runs WHERE ended IS NULL").all()) {
        const id = String(row.id);
        if (row.kind === "run") {
          if (!active.has(id)) finish(id, false, "interrupted", null, now);
        } else {
          const job = db.prepare("SELECT state FROM jobs WHERE id=?").get(id);
          if (job?.state !== "running" && job?.state !== "queued") finish(id, job?.state === "done", "", null, now);
        }
      }
      db.prepare("DELETE FROM routine_runs WHERE ended<?").run(now - 7 * 86400000);
      for (const row of db.prepare("SELECT * FROM routines WHERE due<=?").all(now)) {
        const spec = JSON.parse(String(row.spec)) as Routine & typeof local;
        const { channel, thread, name, run, child, note } = spec;
        const due = Number(row.due);
        const { next, times } = timing(spec, now, due);
        db.prepare("UPDATE routines SET due=? WHERE name=?").run(next, row.name);
        const busy = db.prepare("SELECT 1 FROM routine_runs WHERE name=? AND ended IS NULL").get(row.name);
        const id = randomUUID();
        const state = busy ? "skipped" : note ? "queued" : "running";
        db.prepare("INSERT INTO routine_runs(id,name,version,due,times,started,ended,state,kind) VALUES(?,?,?,?,?,?,?,?,?)")
          .run(id, row.name, row.version, due, times, now, busy || note ? now : null, state, run ? "run" : child ? "child" : "note");
        if (busy) continue;
        const info = name + " due " + new Date(due).toISOString() + ", late " + (now - due) + "ms, occurrences " + times + (times === 1000 ? "+" : "");
        if (run) pending.push(() => launch(id, spec, due, times));
        else if (child) {
          insertJob(db, id, { channel, thread, routine: name }, info + "\n" + child +
            "\nReturn NO_UPDATE alone if nothing needs attention.", spec.model, spec.thinking ?? "xhigh");
        } else enqueue(db, { channel, thread, ts: "", id: "wake:" + id, reason: "patrol",
          text: "Scheduled check: " + info + "\n" + note }, now);
      }
      return pending;
    });
    for (const start of commands) start();
  }
  return { tick, close() { for (const stop of active.values()) stop(); } };
}
