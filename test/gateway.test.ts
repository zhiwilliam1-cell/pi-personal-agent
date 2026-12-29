import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { gateway, type Event } from "../src/gateway.ts";
import { fromSlack, withdrawnId } from "../src/slack.ts";

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "gateway-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const replies: string[] = [];
  return {
    directory, demo: true, replies,
    deliver: async (event: Event, kind: string, value: string) => {
      replies.push([event.channel, event.thread, kind, value].join("/"));
    },
  };
}
const dm: Event = { id: "a", ts: "1", channel: "D1", thread: "", text: "青山", reason: "direct" };

test("Slack only accepts original owner messages and preserves the reply thread", () => {
  const identity = { team: "T", owner: "U", bot: "B" };
  const event = { type: "message", channel: "C", user: "U", ts: "2", thread_ts: "1", text: "<@B> hi" };
  const parse = (changes = {}) => fromSlack({ team_id: "T", event: { ...event, ...changes } }, identity);
  assert.equal(parse()?.reason, "mention");
  assert.equal(parse()?.thread, "1");
  assert.equal(parse({ type: "app_mention" })?.id, parse()?.id);
  assert.equal(parse({ text: "hi" })?.reason, "ambient");
  assert.equal(parse({ channel: "D1", text: "hi" })?.reason, "direct");
  for (const change of [{ user: "other" }, { bot_id: "B" }, { subtype: "message_changed" }, { text: " " }])
    assert.equal(parse(change), undefined);
  assert.equal(fromSlack({ team_id: "other", event }, identity), undefined);
});

test("persist before wake, replay the same SDK request after interruption and isolate threads", async t => {
  const options = setup(t);
  let app = gateway(options);
  app.receive(dm);
  await app.close();
  app = gateway(options);
  app.receive(dm);
  await Promise.all([app.drain(), app.drain()]);
  await app.close();
  assert.equal(options.replies.length, 1);
  assert.match(options.replies[0], /^D1\/\/send\/离线演示 · 第 1 轮/);

  const db = new DatabaseSync(join(options.directory, "gateway.sqlite"));
  // Reconstruct the crash window between SDK completion and the gateway's ready marker.
  db.exec("UPDATE inbox SET state='running'; UPDATE outbox SET state='queued'");
  db.close();
  options.replies.length = 0;
  app = gateway(options);
  app.receive({ ...dm, id: "b", thread: "2" });
  app.receive({ ...dm, id: "c", text: "上条消息" });
  await app.drain();
  await app.close();
  assert.equal(options.replies.length, 3);
  assert.match(options.replies[1], /^D1\/2\/send\/.*第 1 轮/);
  assert.match(options.replies[2], /第 2 轮.*青山/);
  assert.doesNotMatch(options.replies.join(""), /内部记录/);
});

test("ambient messages wait for silence, coalesce and require a positive decision", async t => {
  const options = setup(t);
  const judged: string[] = [];
  const app = gateway({ ...options, judge: async text => { judged.push(text); return text.includes("任务"); } });
  const event = { ...dm, reason: "ambient" as const };
  const now = Date.now();
  app.receive(event, now - 5000);
  app.receive({ ...event, id: "b", text: "任务" }, now - 4000);
  app.receive({ ...event, thread: "2", id: "c" }, now - 3500);
  app.receive({ ...event, thread: "3", id: "d" });
  await app.drain();
  await app.close();
  assert.deepEqual(judged, ["青山\n任务", "青山"]);
  assert.equal(options.replies.length, 1);
});

test("a lost receipt never causes an automatic second send", async t => {
  const options = setup(t);
  let attempts = 0;
  const app = gateway({ ...options, deliver: async () => { attempts++; throw Error("timeout"); } });
  app.receive(dm);
  await app.drain();
  await app.close();
  const reopened = gateway(options);
  reopened.receive(dm);
  await reopened.drain();
  await reopened.close();
  assert.equal(attempts, 1);
  assert.deepEqual(options.replies, []);
  const db = new DatabaseSync(join(options.directory, "gateway.sqlite"));
  assert.equal(db.prepare("SELECT state FROM outbox").get()?.state, "unknown");
  db.close();
});

test("patrol survives shutdown and cannot reschedule itself", async t => {
  const options = setup(t);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const seen: string[] = [];
  const open: NonNullable<Parameters<typeof gateway>[0]["open"]> = async (_, actions) => ({
    async submit(text) {
      seen.push(text);
      assert.equal((actions!.history() as unknown[]).length, seen.length);
      if (seen.length === 1) {
        actions!.schedule(1, "check");
        actions!.queue("react", "eyes");
      } else {
        assert.throws(() => actions!.schedule(1, "again"));
        assert.throws(() => actions!.queue("react", "eyes"));
        actions!.queue("send", "checked");
      }
      return undefined;
    },
    async close() {},
  });
  let app = gateway({ ...options, open });
  app.receive(dm);
  await app.drain();
  await app.close();
  assert.deepEqual(options.replies, ["D1//react/eyes"]);
  t.mock.method(Date, "now", () => now + 1500);
  app = gateway({ ...options, open });
  await app.drain();
  await app.close();
  assert.deepEqual(options.replies, ["D1//react/eyes", "D1//send/checked"]);
  assert.deepEqual(seen, ["青山", "Scheduled check: check"]);
});

test("Slack deletions use the original timestamp and verify owner and workspace", () => {
  const identity = { team: "T", owner: "U", bot: "B" };
  const event = { type: "message", subtype: "message_deleted", channel: "C", ts: "9",
    deleted_ts: "1", previous_message: { user: "U" } };
  assert.equal(withdrawnId({ event, team_id: "T" }, identity), "C:1");
  assert.equal(withdrawnId({ event, team_id: "other" }, identity), undefined);
  assert.equal(withdrawnId({ event, team_id: "T" }, { ...identity, owner: "other" }), undefined);
});

test("withdrawn messages stay cancelled across restart and out-of-order redelivery", async t => {
  const options = setup(t);
  let app = gateway(options);
  app.receive(dm);
  app.withdraw(dm.id);
  app.withdraw("later");
  await app.close();
  app = gateway(options);
  app.receive(dm);
  app.receive({ ...dm, id: "later" });
  await app.drain();
  await app.close();
  assert.deepEqual(options.replies, []);
});

for (const withdrawn of ["a", "b"]) {
  test("withdrawal of " + withdrawn + " invalidates an in-flight decision without losing the survivor", async t => {
    const options = setup(t);
    const decisions: string[] = [];
    const app = gateway({
      ...options,
      judge: async text => {
        decisions.push(text);
        if (decisions.length === 1) app.withdraw(withdrawn);
        return true;
      },
    });
    const first = { ...dm, reason: "ambient" as const };
    app.receive(first, Date.now() - 6000);
    app.receive({ ...first, id: "b", text: "白云" }, Date.now() - 5000);
    app.receive(first); // A duplicate must not delay the batch.
    await app.drain();
    await app.close();
    assert.deepEqual(decisions, ["青山\n白云", withdrawn === "a" ? "白云" : "青山"]);
    assert.equal(options.replies.length, 1);
  });
}

test("only one fresh mention in the same active thread can join a turn", async t => {
  const options = setup(t);
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const calls: string[] = [];
  const app = gateway({ ...options, open: async (_, actions) => ({
    async submit(text, id, steer) {
      calls.push([id, steer ? "steer" : "normal", text].join("/"));
      if (id === "a") {
        start.resolve();
        await finish.promise;
      }
      if (!steer) actions!.queue("send", id);
      return undefined;
    },
    async close() {},
  }) });
  const mention = { ...dm, thread: "t", reason: "mention" as const };
  app.receive(mention);
  const work = app.drain();
  await start.promise;
  app.receive({ ...mention, id: "other", thread: "other" });
  app.receive({ ...mention, id: "b", text: "换成中文" });
  app.receive({ ...mention, id: "b" });
  app.receive({ ...mention, id: "c" });
  assert.deepEqual(calls, ["a/normal/青山", "b/steer/[同一线程中有人再次 @ 你] 换成中文"]);
  finish.resolve();
  await work;
  await app.close();
  assert.deepEqual(options.replies, ["D1/t/send/a", "D1/other/send/other", "D1/t/send/c"]);
});

test("after send, keep mentions queued through graceful shutdown and resume once", async t => {
  const options = setup(t);
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let closed = 0;
  const open: NonNullable<Parameters<typeof gateway>[0]["open"]> = async (_, actions) => ({
    async submit(_, id, steer) {
      assert.ok(!steer);
      actions!.queue("send", id);
      start.resolve();
      await finish.promise;
      return undefined;
    },
    async close() { closed++; },
  });
  const mention = { ...dm, reason: "mention" as const };
  const app = gateway({ ...options, open });
  app.receive(mention);
  const work = app.drain();
  await start.promise;
  app.receive({ ...mention, id: "b" });
  const closing = app.close();
  finish.resolve();
  await Promise.all([work, closing, app.close()]);
  assert.equal(closed, 1);
  assert.deepEqual(options.replies, ["D1//send/a"]);
  const resumed = gateway({ ...options, open });
  await resumed.drain();
  await resumed.close();
  assert.deepEqual(options.replies, ["D1//send/a", "D1//send/b"]);
});

test("failed channel startup cleans up and leaves the inbox for the next instance", async t => {
  const { runChannel } = await import("../src/runtime.ts");
  const options = setup(t);
  let stopped = 0;
  await assert.rejects(runChannel({
    async start(inbox) { inbox.receive(dm); throw Error("startup interrupted"); },
    async listen() { assert.fail("not started"); },
    deliver: options.deliver,
    async stop() { stopped++; },
  }, options), /startup interrupted/);
  assert.equal(stopped, 1);
  assert.deepEqual(options.replies, []);
  await runChannel({ deliver: options.deliver, async listen() {} }, options);
  assert.equal(options.replies.length, 1);
});
