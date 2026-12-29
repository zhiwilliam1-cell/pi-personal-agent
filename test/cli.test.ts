import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "personal-agent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(dir: string, ...args: string[]) {
  return spawnSync(process.execPath, ["src/main.ts", "--data-dir", dir, ...args], {
    encoding: "utf8", timeout: 15_000, env: { HOME: dir, PATH: process.env.PATH },
  });
}

function demo(dir: string, id: string, text: string) {
  const result = run(dir, "--demo", "--id", id, text);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("a new process reads its previous message from SQLite", t => {
  const dir = workspace(t);
  assert.match(demo(dir, "one", "项目代号青山"), /第 1 轮/);
  assert.ok(existsSync(join(dir, "demo.sqlite")));
  assert.match(demo(dir, "two", "上一条是什么"), /第 2 轮.*项目代号青山/);
  assert.match(demo(workspace(t), "two", "上一条是什么"), /第 1 轮/);
});

test("retrying an old request returns its own reply without adding a turn", t => {
  const dir = workspace(t);
  const first = demo(dir, "a", "第一条");
  demo(dir, "b", "第二条");
  assert.equal(demo(dir, "a", "第一条"), first);
  assert.match(demo(dir, "c", "第三条"), /第 3 轮.*第二条/);
});

test("empty input and missing credentials fail before opening storage", t => {
  const dir = workspace(t);
  const empty = run(dir, "--demo", " ");
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /用法/);
  const live = run(dir, "你好");
  assert.equal(live.status, 1);
  assert.match(live.stderr, /OPENAI_API_KEY/);
  assert.ok(!existsSync(join(dir, "agent.sqlite")));
  assert.ok(!existsSync(join(dir, "demo.sqlite")));
});

test("interactive demo sends only explicit tool output and survives EOF", t => {
  const dir = workspace(t);
  const chat = (input: string) => spawnSync(process.execPath,
    ["src/main.ts", "--demo", "--interactive", "--data-dir", dir], { encoding: "utf8", input, timeout: 15000 });
  const first = chat("青山\n第二条\n");
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /第 2 轮.*青山/);
  assert.doesNotMatch(first.stdout, /内部记录/);
  assert.match(chat("第三条\n/exit\n").stdout, /第 3 轮.*第二条/);
  assert.equal(run(dir, "--slack", "--demo").status, 1);
});

test("local events use independent scopes and deduplicate across real process restarts", t => {
  const dir = workspace(t);
  function play(...rows: object[]) {
    const result = spawnSync(process.execPath, ["src/main.ts", "--events", "--data-dir", dir], {
      input: rows.map(row => JSON.stringify(row)).join("\n"), encoding: "utf8", timeout: 15000,
      env: { HOME: dir, PATH: process.env.PATH },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  }
  const a = { id: "a", channel: "mock", thread: "one", text: "青山" };
  const b = { ...a, id: "b", thread: "two", text: "白云" };
  const sent = play(a, b, { withdraw: "c" });
  assert.deepEqual(sent.map(x => [x.thread, x.kind]), [["one", "send"], ["two", "send"]]);
  assert.match(sent[1].value, /第 1 轮/);
  const resumed = play(a, { ...a, id: "c" }, { ...a, id: "d", reason: "mention" });
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].id, "d");
  assert.match(resumed[0].value, /第 2 轮.*青山/);
  assert.equal(run(dir, "--events", "--slack").status, 1);
});

test("named profiles isolate the same request ID and never overwrite existing setup", t => {
  const dir = workspace(t);
  for (const bot of ["work", "home"]) {
    assert.equal(run(dir, "--bot", bot, "--init").status, 0);
    assert.equal(run(dir, "--bot", bot, "--check-bot").status, 0);
    assert.equal(run(dir, "--bot", bot, "--init").status, 1);
    assert.ok(existsSync(join(dir, "bots", bot, "workspace")));
    assert.match(run(dir, "--bot", bot, "--demo", "--id", "same", bot).stdout, /第 1 轮/);
  }
  for (const bot of ["work", "home"]) {
    assert.match(run(dir, "--bot", bot, "--demo", "上一条").stdout, new RegExp("第 2 轮.*" + bot));
  }
  assert.equal(run(dir, "--bot", "../outside", "--init").status, 1);
  assert.equal(run(dir, "--bot", "missing", "--check-bot").status, 1);
});
