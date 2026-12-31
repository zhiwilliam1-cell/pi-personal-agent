import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { inspectBot } from "../src/control.ts";
import { botDirectory, initBot } from "../src/profile.ts";

test("independent clients share a durable local assistant without duplicating a request", { timeout: 30000 }, async t => {
  const base = mkdtempSync(join(tmpdir(), "local chat-"));
  const directory = botDirectory(base, "work");
  initBot(directory, "work");
  const args = ["src/main.ts", "--bot", "work", "--data-dir", base];
  const env = { HOME: base, PATH: process.env.PATH };
  const run = async (...flags: string[]) => (await promisify(execFile)(process.execPath, [...args, ...flags], { env, timeout: 10000 })).stdout;
  const ask = (id: string, text: string) => run("--chat", "--demo", "--id", id, text);
  const children = new Set<ReturnType<typeof spawn>>();
  t.after(() => {
    for (const child of children) if (child.exitCode === null) child.kill();
    rmSync(base, { recursive: true, force: true });
  });
  async function start() {
    const child = spawn(process.execPath, [...args, "--demo", "--serve"], { env, stdio: ["ignore", "ignore", "pipe"] });
    children.add(child);
    let diagnostics = "";
    child.stderr.setEncoding("utf8").on("data", data => { diagnostics = (diagnostics + data).slice(-1000); });
    const exit = once(child, "exit");
    for (let i = 0; i < 200; i++) {
      if (child.exitCode !== null || child.signalCode)
        throw Error("service exited before startup: " + (child.signalCode ?? child.exitCode) + " " + diagnostics);
      if (inspectBot(directory).state === "running") return async () => {
        await run("--stop");
        assert.equal((await exit)[0], 0);
      };
      await sleep(50);
    }
    throw Error("startup timed out " + diagnostics);
  }
  await assert.rejects(ask("a", "青山"), /--serve/);
  const stop = await start();
  const [a, b] = await Promise.all([ask("a", "青山"), ask("a", "青山")]);
  assert.equal(a, b);
  assert.match(a, /第 1 轮/);
  await assert.rejects(ask("a", "冲突"), /不同内容/);
  await assert.rejects(run("--chat", "在线"), /--serve/);
  await stop();
  const stopAgain = await start();
  assert.match(await ask("b", "上一条"), /第 2 轮.*青山/);
  await stopAgain();
  assert.equal(JSON.parse(await run("--demo", "--replies")).length, 2);
});
