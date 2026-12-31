import type { Report } from "./supervisor.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// The OS releases SQLite's writer lock even after SIGKILL. Never signal a PID
// from a stale status file. Each stop request addresses one specific run.
function lease(directory: string) {
  const db = new DatabaseSync(join(directory, "run.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return;
    throw error;
  }
}

export function inspectBot(directory: string, stop = false) {
  if (!existsSync(join(directory, "bot.json"))) throw Error("找不到助手配置");
  const lock = lease(directory);
  if (lock) {
    lock.close();
    return { state: "stopped" };
  }
  const file = join(directory, "run.json");
  if (!existsSync(file)) return { state: "starting" };
  const { id, pid, mode, started, phase } = JSON.parse(readFileSync(file, "utf8"));
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw Error("运行记录损坏");
  const request = join(directory, "stop-" + id);
  if (stop && !existsSync(request)) writeFileSync(request, "", { flag: "wx", mode: 0o600 });
  return { pid, mode, started, ...(existsSync(request) ? { state: "stopping" } : phase ?? { state: "running" }) };
}

export async function managed(directory: string, mode: string, run: (signal: AbortSignal, report: Report) => Promise<void>) {
  // Status probes briefly take the same SQLite writer lock. Keep probes
  // nonblocking and retry only startup, without weakening mutual exclusion.
  let lock = lease(directory);
  for (const delay of [5, 10, 20, 40, 80]) {
    if (lock) break;
    await sleep(delay);
    lock = lease(directory);
  }
  if (!lock) throw Error("该助手已经在运行，请使用 --status 查看");
  const id = randomUUID();
  const file = join(directory, "run.json");
  const request = join(directory, "stop-" + id);
  const controller = new AbortController();
  const stop = () => controller.abort();
  let timer: NodeJS.Timeout | undefined;
  try {
    const info = { id, pid: process.pid, mode, started: new Date().toISOString() };
    const report: Report = phase => {
      writeFileSync(file + "." + id, JSON.stringify({ ...info, phase }), { flag: "wx", mode: 0o600 });
      renameSync(file + "." + id, file);
    };
    report({ state: "starting" });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    timer = setInterval(() => { if (existsSync(request)) stop(); }, 250);
    await run(controller.signal, report);
  } finally {
    clearInterval(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      rmSync(file, { force: true });
      rmSync(request, { force: true });
    } finally {
      lock.close();
    }
  }
}
