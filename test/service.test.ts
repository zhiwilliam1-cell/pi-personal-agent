import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { applyService, servicePlan } from "../src/service.ts";

const options = {
  base: "/home/test/A & B", home: "/home/test", bot: "work", uid: 501,
  node: "/opt/node bin/node", script: "/opt/pi/main.js", demo: true,
};

test("macOS launch agent parses as a plist with distinct, absolute arguments", t => {
  const home = mkdtempSync(join(tmpdir(), "service & test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plan = servicePlan({ ...options, platform: "darwin", home });
  assert.ok(plan.content.includes("A &amp; B"));
  assert.ok(plan.content.includes("<string>--demo</string>"));
  assert.equal(plan.install[0][2], "gui/501");
  assert.equal(applyService(plan, "preview"), plan.content);
  assert.equal(existsSync(dirname(plan.path)), false);
  if (process.platform === "darwin") {
    const file = join(home, "test.plist");
    writeFileSync(file, plan.content);
    const result = spawnSync("plutil", ["-lint", file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout);
  }
});

test("systemd escapes variable and specifier syntax; Windows runs only as the logged in user", () => {
  const linux = servicePlan({ ...options, platform: "linux", base: "/home/100%/$HOME" });
  assert.ok(linux.content.includes('"/home/100%%/$$HOME"'));
  assert.ok(linux.install.every(command => command[1] === "--user"));
  const windows = servicePlan({ ...options, platform: "win32", node: "C:\\Node JS\\node.exe",
    home: "C:\\Users\\Person", base: "C:\\Users\\Person\\My Bots", script: "C:\\pi\\main.js", user: "HOST\\Person" });
  assert.match(windows.content, /InteractiveToken/);
  assert.match(windows.content, /LeastPrivilege/);
  assert.ok(windows.content.includes("&quot;C:\\Users\\Person\\My Bots&quot;"));
  assert.equal(windows.install[0].includes("/F"), false);
  assert.throws(() => servicePlan({ ...options, platform: "linux", bot: "../bad" }));
  assert.throws(() => servicePlan({ ...options, platform: "linux", base: "/tmp/x\nY" }));
});

test("service lifecycle only modifies the managed definition and preserves bot data", t => {
  const home = mkdtempSync(join(tmpdir(), "service-lifecycle-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plan = servicePlan({ ...options, platform: "linux", home });
  const calls: string[] = [];
  const run = (command: string[]) => {
    calls.push(command[2]);
    return { ok: command[2] !== "is-active", output: "", error: "" };
  };
  const data = join(home, "bot.json");
  writeFileSync(data, "my data");
  applyService(plan, "install", run);
  assert.ok(existsSync(plan.path));
  assert.throws(() => applyService(plan, "install", run));
  applyService(plan, "start", run);
  applyService(plan, "stop", run);
  applyService(plan, "uninstall", run);
  assert.deepEqual(calls.filter(c => c !== "is-active"), ["daemon-reload", "enable", "start", "stop", "disable", "daemon-reload"]);
  assert.equal(existsSync(plan.path), false);
  assert.equal(readFileSync(data, "utf8"), "my data");
  writeFileSync(plan.path, "unrelated service");
  assert.throws(() => applyService(plan, "uninstall", run));
  assert.equal(readFileSync(plan.path, "utf8"), "unrelated service");
});

test("failed registration rolls back the private definition and permits another install", t => {
  const home = mkdtempSync(join(tmpdir(), "service-retry-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plan = servicePlan({ ...options, platform: "darwin", home });
  assert.throws(() => applyService(plan, "install", () => ({ ok: false, output: "", error: "bootstrap failed" })),
    /bootstrap failed/);
  assert.equal(existsSync(plan.path), false);
  applyService(plan, "install", command => ({ ok: command[1] !== "print", output: "", error: "" }));
  assert.equal(readFileSync(plan.path, "utf8"), plan.content);
});
