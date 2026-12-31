import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspectBot } from "../src/control.ts";
import { botDirectory, initBot } from "../src/profile.ts";

test("status, duplicate startup, crash recovery and shutdown across processes", { timeout: 15000 }, async t => {
  const base = mkdtempSync(join(tmpdir(), "personal-agent-control-"));
  const directory = botDirectory(base, "test");
  initBot(directory, "test");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const args = ["src/main.ts", "--data-dir", base, "--bot", "test"];
  const run = (...flags: string[]) => spawnSync(process.execPath, [...args, ...flags], { timeout: 5000, encoding: "utf8" });
  async function start() {
    const child = spawn(process.execPath, [...args, "--interactive", "--demo"]);
    const exited = once(child, "exit");
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); });
    child.stdin.write("你好\n");
    await once(child.stdout, "data");
    for (let i = 0; i < 100 && inspectBot(directory).state !== "running"; i++) await delay(10);
    assert.equal(JSON.parse(run("--status").stdout).pid, child.pid);
    return { child, exited };
  }
  const first = await start();
  assert.match(run("--demo", "--interactive").stderr, /已经在运行/);
  first.child.kill("SIGKILL");
  await first.exited;
  assert.equal(inspectBot(directory).state, "stopped");
  const second = await start();
  assert.equal(JSON.parse(run("--stop").stdout).state, "stopping");
  assert.equal((await second.exited)[0], 0);
  assert.equal(JSON.parse(run("--status").stdout).state, "stopped");
});

test("a brief status probe cannot prevent startup, while a real lease still excludes another worker", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { managed } = await import("../src/control.ts");
  const base = mkdtempSync(join(tmpdir(), "startup-probe-"));
  const directory = botDirectory(base, "work");
  initBot(directory, "work");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const probe = new DatabaseSync(join(directory, "run.sqlite"));
  probe.exec("BEGIN IMMEDIATE");
  const release = setTimeout(() => probe.close(), 20);
  t.after(() => { clearTimeout(release); if (probe.isOpen) probe.close(); });
  let starts = 0;
  await managed(directory, "serve", async (_, report) => {
    starts++;
    report({ state: "running" });
    assert.equal(inspectBot(directory).state, "running");
    await assert.rejects(managed(directory, "serve", async () => { starts++; }), /已经在运行/);
  });
  assert.equal(starts, 1);
  assert.equal(inspectBot(directory).state, "stopped");
});
