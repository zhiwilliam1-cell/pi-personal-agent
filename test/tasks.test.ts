import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { gateway, type Event } from "../src/gateway.ts";
import { initBot, watchProfile } from "../src/profile.ts";
import { inspectTasks, type RunStep } from "../src/tasks.ts";

const direct: Event = { channel: "D1", thread: "t1", reason: "direct", id: "a", ts: "1", text: "start" };

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "tasks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "assistant");
  initBot(root, "work");
  const directory = join(root, "terminal-demo");
  const profile = watchProfile(root);
  const sent: [string, string, string][] = [];
  const deliver = async (e: Event, _: string, text: string) => { sent.push([e.channel, e.thread, text]); };
  return { options: { directory, demo: true, profile, deliver }, sent, directory };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail("任务未达到预期状态");
}

test("SDK delegates with a separate durable child and delivers one result via the parent", async t => {
  const { options, sent, directory } = setup(t);
  const app = gateway(options);
  try {
    app.receive({ ...direct, text: "/task prepare outline" });
    await app.drain();
    await until(() => inspectTasks(directory)[0]?.state === "done");
    await app.drain();
    await app.drain();
    assert.equal(sent.length, 2);
    assert.match(sent[0][2], /prepare outline/);
    assert.match(sent[1][2], /"state":"done"/);
    assert.match(sent[1][2], /第 1 轮/);
    assert.equal(JSON.parse(sent[0][2]).id, JSON.parse(sent[1][2]).id);
  } finally { await app.close(); }
});

test("busy child reports progress, accepts queued guidance and keeps the original route", async t => {
  const { options, sent, directory } = setup(t);
  const release = Promise.withResolvers<void>();
  const steps: string[] = [];
  const runChild: RunStep = async (step, progress) => {
    steps.push(step.text);
    progress("reading");
    await release.promise;
    return "finished " + step.text;
  };
  let id = "";
  const app = gateway({ ...options, runChild, open: async (_, actions) => ({
    async submit(text) {
      const task = actions!.task!;
      if (text === "start") {
        assert.throws(() => task("bad", { action: "start", model: "bad/model", text }));
        const start = () => task("first", { action: "start", text, thinking: "high" }) as { id: string };
        id = start().id;
        assert.equal(start().id, id);
      } else if (text === "private") {
        task("guide", { action: "send", id, text: "revised" });
        actions!.queue("send", "still responsive");
      } else if (text === "public") {
        assert.throws(() => task("list", { action: "list" }));
        assert.throws(() => task("cancel", { action: "stop", id }));
        actions!.queue("send", "isolated");
      } else {
        assert.throws(() => task("recursive", { action: "start", text }));
        actions!.queue("send", text);
      }
      return undefined;
    },
    async close() {},
  }) });
  try {
    app.receive(direct);
    app.receive({ ...direct, channel: "local", id: "b", text: "private" });
    app.receive({ ...direct, channel: "C2", id: "c", reason: "mention", text: "public" });
    await app.drain();
    assert.equal(sent.length, 2);
    assert.equal(inspectTasks(directory, id)[0].progress, "reading");
    assert.equal(inspectTasks(directory, id)[0].waiting, 1);
    release.resolve();
    await until(() => inspectTasks(directory)[0]?.state === "done");
    await app.drain();
    assert.deepEqual(steps, ["start", "revised"]);
    assert.deepEqual(sent[2].slice(0, 2), ["D1", "t1"]);
    assert.match(sent[2][2], /finished revised/);
  } finally { release.resolve(); await app.close(); }
});

test("pause resumes the same step after restart while explicit stop suppresses late output", async t => {
  const { options, sent, directory } = setup(t);
  const seen: number[] = [];
  const runChild: RunStep = async ({ seq }, _, signal) => {
    seen.push(seq);
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return "stale output";
  };
  const start = () => gateway({ ...options, runChild });
  const first = start();
  first.receive({ ...direct, text: "/task wait" });
  await first.drain();
  await first.close();
  const id = String(inspectTasks(directory)[0].id);
  const second = gateway({ ...options, runChild, open: async (_, actions) => ({
    async submit() { actions!.task!("stop", { action: "stop", id }); return undefined; },
    async close() {},
  }) });
  second.receive({ ...direct, id: "cancel", text: "cancel" });
  await second.drain();
  await second.close();
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);
  assert.equal(inspectTasks(directory)[0].state, "cancelled");
  const third = start();
  await third.drain();
  await third.close();
  assert.equal(sent.length, 1);
  assert.equal(seen.length, 2);
});

test("real worker harness pauses during model I/O, resumes and has no channel or memory tools", { timeout: 8000 }, async t => {
  const { catalog } = await import("../src/catalog.ts");
  const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const provider = fauxProvider();
  (catalog() as ReturnType<typeof import("@earendil-works/pi-ai").createModels>).setProvider(provider.provider);
  const { options, directory, sent } = setup(t);
  const busy = Promise.withResolvers<void>();
  let context = "";
  provider.setResponses([
    input => {
      context = JSON.stringify(input);
      return fauxAssistantMessage(fauxToolCall("progress", { text: "reviewing" }), { stopReason: "toolUse" });
    },
    async (_, stream) => {
      busy.resolve();
      await sleep(5000, undefined, { signal: stream?.signal });
      return fauxAssistantMessage("late");
    },
    fauxAssistantMessage("resumed"),
  ]);
  const start = () => gateway({ ...options, demo: false, open: async (_, actions) => ({
    async submit(text) {
      if (text === "start") actions!.task!("io", { action: "start", text, model: "faux/faux-1" });
      else actions!.queue("send", text);
      return undefined;
    },
    async close() {},
  }) });
  const app = start();
  app.receive(direct);
  await app.drain();
  await busy.promise;
  assert.equal(inspectTasks(directory)[0].progress, "reviewing");
  assert.doesNotMatch(context, /"name":"(memory_save|send|write|edit|task)"/);
  await app.close();
  const restarted = start();
  try {
    await restarted.drain();
    await until(() => ["done","failed"].includes(String(inspectTasks(directory)[0].state)));
    await restarted.drain();
    assert.equal(sent.length, 1);
    assert.match(sent[0][2], /resumed/);
  } finally { await restarted.close(); }
});

test("worker limit queues excess jobs and a failed step reports once without disclosing the exception", async t => {
  const { options, directory, sent } = setup(t);
  const release = Promise.withResolvers<void>();
  const started: string[] = [];
  const app = gateway({
    ...options,
    runChild: async step => {
      started.push(step.text);
      await release.promise;
      if (step.text === "b") throw Error("sensitive detail");
      return "done";
    },
    open: async (_, actions) => ({
      async submit(text) {
        if (text === "start") {
          for (const name of ["a", "b", "c"]) actions!.task!(name, { action: "start", text: name });
        } else actions!.queue("send", text);
        return undefined;
      },
      async close() {},
    }),
  });
  try {
    app.receive(direct);
    await app.drain();
    assert.deepEqual(started, ["a", "b"]);
    assert.equal(inspectTasks(directory).filter(row => row.state === "queued").length, 1);
    release.resolve();
    await until(() => inspectTasks(directory).every(row => ["done", "failed"].includes(String(row.state))));
    await app.drain();
    assert.deepEqual(started, ["a", "b", "c"]);
    assert.equal(sent.length, 3);
    assert.equal(sent.filter(row => row[2].includes('"state":"failed"')).length, 1);
    assert.doesNotMatch(JSON.stringify(sent), /sensitive detail/);
  } finally { release.resolve(); await app.close(); }
});
