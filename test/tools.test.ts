import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { messaging } from "../src/tools.ts";

test("the SDK executes messaging and file delivery tools and carries a handoff across reset", async t => {
  const models = createModels();
  const provider = fauxProvider();
  models.setProvider(provider.provider);
  const calls: unknown[] = [];
  const registry = createRegistry();
  registry.install(messaging({
    queue: (kind, value) => calls.push([kind, value]),
    page: input => { calls.push(["page", input.action]); return []; },
    ask: (text, options) => calls.push(["choice", text, options]),
    sendFile: name => calls.push(["file", name]),
    history: () => ["history marker"],
    schedule: (seconds, task) => calls.push([seconds, task]),
  }, () => root));
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  t.after(() => harness.close(context));
  const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
  harness.resume();
  const results: string[] = [];
  provider.setResponses([
    fauxAssistantMessage([
      fauxToolCall("clock", {}), fauxToolCall("context_status", {}), fauxToolCall("log_query", {}),
      fauxToolCall("react", { emoji: "eyes" }), fauxToolCall("send", { text: "hello" }),
      fauxToolCall("page", { action: "list" }),
      fauxToolCall("secret_link", { action: "create", name: "DEMO_KEY" }),
      fauxToolCall("ask_choice", { text: "when", options: ["now", "later"] }),
      fauxToolCall("send_file", { name: "report.pdf" }),
      fauxToolCall("patrol_schedule", { seconds: 30, task: "check" }),
    ], { stopReason: "toolUse" }),
    ({ messages }) => {
      for (const m of messages) if (m.role === "toolResult" && !m.isError) results.push(JSON.stringify(m.content));
      return fauxAssistantMessage(fauxToolCall("context_reset", { note: "handoff marker" }), { stopReason: "toolUse" });
    },
    fauxAssistantMessage("finished"),
  ]);
  const turn = await root.submit({ type: "input", content: "test" }, context);
  const result = await turn.wait(context);
  assert.equal(results.length, 10);
  assert.match(results.join(" "), /history marker/);
  const clock = JSON.parse(JSON.parse(results.find(text => text.includes("unixMs"))!)[0].text);
  assert.equal(clock.utc, new Date(clock.unixMs).toISOString());
  assert.equal(clock.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.ok(clock.local);
  assert.deepEqual(calls.sort(), [[30, "check"], ["choice", "when", ["now", "later"]], ["file", "report.pdf"], ["page", "list"], ["page", "secret"], ["react", "eyes"], ["send", "hello"]]);
  assert.match(JSON.stringify((await root.context(context)).messages), /handoff marker/);
  assert.equal(result.status, "unanswered");
  assert.equal(result.reason, "reset");
});

test("Pi Durable exposes a steer after the running tool round and rejects an idle steer", async t => {
  const { ConversationIdle, defineExtension, defineTool } = await import("@earendil-works/pi-durable");
  const { obj } = await import("@earendil-works/pi-schema");
  const models = createModels();
  const provider = fauxProvider();
  models.setProvider(provider.provider);
  const registry = createRegistry();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  registry.install(defineExtension({ name: "testing", tools: [defineTool({
    name: "pause", description: "Wait", parameters: obj({}),
    execute: async () => { started.resolve(); await release.promise; return {}; },
  })] }));
  let input = "";
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall("pause", {}), { stopReason: "toolUse" }),
    ({ messages }) => {
      input = JSON.stringify(messages);
      return fauxAssistantMessage("updated");
    },
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  t.after(() => harness.close(context));
  const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
  harness.resume();
  const steer = () => root.submit({ type: "input", content: "use Chinese", whenBusy: "steer", whenIdle: "reject" }, context);
  await assert.rejects(steer, ConversationIdle);
  const first = await root.submit({ type: "input", content: "write" }, context);
  await started.promise;
  const second = await steer();
  release.resolve();
  assert.equal((await first.wait(context)).status, "done");
  assert.equal((await second.wait(context)).status, "done");
  assert.match(input, /use Chinese/);
});
