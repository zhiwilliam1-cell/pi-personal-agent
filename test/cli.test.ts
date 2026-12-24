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
