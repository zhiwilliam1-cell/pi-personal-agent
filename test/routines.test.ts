import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { scheduleCommand } from "../src/schedule-cli.ts";
import { manage, scheduler, timing } from "../src/routines.ts";
import { taskPool } from "../src/tasks.ts";
import { setupMailbox } from "../src/mailbox.ts";

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "routines-"));
  const db = new DatabaseSync(":memory:");
  setupMailbox(db);
  const clock = scheduler(db, base);
  t.after(() => { clock.close(); db.close(); rmSync(base, { recursive: true, force: true }); });
  return { db, clock, base, messages: () => db.prepare("SELECT event FROM inbox").all().map(r => JSON.parse(String(r.event))) };
}
const input = { action: "add", name: "check", every: "1s" };
const dm = { channel: "D1", thread: "123" };

test("intervals and local Cron coalesce and limit catch-up", () => {
  assert.deepEqual(timing(input, 4300, 1000), { next: 5300, times: 4 });
  const due = new Date(2026, 0, 9, 8).getTime();
  assert.deepEqual(timing({ action: "add", cron: "0 8-22/3 * * *" }, due + 7 * 3600000, due),
    { next: due + 9 * 3600000, times: 3 });
  assert.equal(timing({ action: "add", cron: "* * * * *" }, due + 86400000, due).times, 1000);
  assert.throws(() => timing({ ...input, every: "0h" }, due));
  assert.throws(() => timing({ ...input, cron: "* * * * *" }, due));
  assert.throws(() => timing({ action: "add", cron: "64 0 * * *" }, due));
});

test("a restarted clock queues a single check to the original DM and keeps future runs independent", t => {
  const { db, base, messages } = fixture(t);
  manage(db, { ...input, note: "first" }, true, dm, 0);
  manage(db, { ...input, note: "second" }, true, dm, 0);
  scheduler(db, base).tick(4100);
  scheduler(db, base).tick(4100);
  assert.equal(messages().length, 1);
  assert.equal(messages()[0].channel, dm.channel);
  assert.match(messages()[0].text, /occurrences 4\nsecond/);
  manage(db, { action: "remove", name: "check" }, true, dm);
  scheduler(db, base).tick(7100);
  assert.equal(messages().length, 1);
});

test("one-off CLI IDs survive cancellation, demo isolation and reopening", t => {
  const { base } = fixture(t);
  const cli = (...args: string[]) => scheduleCommand(base, true, "--wake", args);
  const args = ["--note", "test", "--in", "1h", "--id", "once"];
  cli(...args);
  cli(...args);
  assert.equal((cli("--list") as unknown[]).length, 1);
  assert.deepEqual(scheduleCommand(base, false, "--wake", ["--list"]), []);
  assert.deepEqual(cli("--cancel", "once"), { cancelled: 1 });
  cli(...args);
  assert.deepEqual(cli("--list"), []);
});

test("scheduled children skip overlap, stay quiet or notify the owner", async t => {
  const { db, clock, messages } = fixture(t);
  let answer = "NO_UPDATE";
  const pool = taskPool(db, true, async () => answer);
  manage(db, { ...input, child: "inspect" }, true, dm, 0);
  clock.tick(1000);
  clock.tick(2000);
  assert.equal(db.prepare("SELECT count(*) AS n FROM routine_runs WHERE state='skipped'").get()?.n, 1);
  pool.pump();
  await wait(10);
  assert.deepEqual(messages(), []);
  answer = "report";
  clock.tick(3000);
  pool.pump();
  await wait(10);
  assert.equal(messages()[0].channel, "D1");
  assert.match(messages()[0].text, /report/);
  await pool.close();
});

test("commands are terminal-only, capture due metadata and suppress consecutive errors", async t => {
  const { db, clock, messages } = fixture(t);
  const spec = { ...input, run: 'echo "$PI_FROM $PI_DUE $PI_DUE_TIMES"; exit 2' };
  assert.throws(() => manage(db, spec, true, dm));
  const start = Date.now();
  manage(db, spec, true, undefined, start);
  assert.deepEqual(manage(db, { action: "list" }, true, dm), []);
  assert.throws(() => manage(db, { ...input, note: "replace" }, true, dm));
  assert.throws(() => manage(db, { action: "remove", name: "check" }, true, dm));
  for (const offset of [3200, 4200]) {
    clock.tick(start + offset);
    await t.waitFor(() => assert.equal(db.prepare("SELECT 1 FROM routine_runs WHERE ended IS NULL").get(), undefined));
  }
  assert.equal(messages().length, 1);
  assert.equal(db.prepare("SELECT tail FROM routine_runs ORDER BY started LIMIT 1").get()?.tail,
    "check " + new Date(start + 1000).toISOString() + " 3\n");
});

test("timeout stops a shell group and shutdown releases outstanding commands", async t => {
  const { db, clock } = fixture(t);
  const start = Date.now();
  manage(db, { ...input, timeout: "1s", run: "sleep 30" }, true, undefined, start);
  clock.tick(start + 1000);
  await t.waitFor(() => assert.ok(db.prepare("SELECT 1 FROM routine_runs WHERE tail LIKE '%timeout'").get()), { timeout: 5000 });
  clock.tick(start + 3000);
  clock.close();
  assert.ok(db.prepare("SELECT 1 FROM routine_runs WHERE tail LIKE '%interrupted'").get());
});

test("offline CLI schedules are consumed by the named gateway only once", async t => {
  const { base } = fixture(t);
  const { gateway } = await import("../src/gateway.ts");
  const { initBot, watchProfile } = await import("../src/profile.ts");
  const { mailbox } = await import("../src/conversation.ts");
  const dir = join(base, "work");
  initBot(dir, "work");
  scheduleCommand(dir, true, "--routine", ["add", "tick", "--every", "1h", "--note", "hello"]);
  const directory = mailbox(dir, true);
  const db = new DatabaseSync(join(directory, "gateway.sqlite"));
  db.prepare("UPDATE routines SET due=?").run(Date.now() - 10000);
  db.close();
  let count = 0;
  for (let i = 0; i < 2; i++) {
    const app = gateway({ directory, demo: true, profile: watchProfile(dir), deliver: async () => {},
      open: async () => ({ async submit() { count++; return undefined; }, async close() {} }) });
    try { await app.drain(); } finally { await app.close(); }
  }
  assert.equal(count, 1);
});
