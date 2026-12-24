import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { messaging } from "../src/tools.ts";

test("the SDK executes the seven messaging tools and carries a handoff across reset", async t => {
  const models = createModels();
  const provider = fauxProvider();
  models.setProvider(provider.provider);
  const calls: unknown[] = [];
  const registry = createRegistry();
  registry.install(messaging({
    queue: (kind, value) => calls.push([kind, value]),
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
  assert.equal(results.length, 6);
  assert.match(results.join(" "), /history marker/);
  const clock = JSON.parse(JSON.parse(results.find(text => text.includes("unixMs"))!)[0].text);
  assert.equal(clock.utc, new Date(clock.unixMs).toISOString());
  assert.equal(clock.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.ok(clock.local);
  assert.deepEqual(calls.sort(), [[30, "check"], ["react", "eyes"], ["send", "hello"]]);
  assert.match(JSON.stringify((await root.context(context)).messages), /handoff marker/);
  assert.equal(result.status, "unanswered");
  assert.equal(result.reason, "reset");
});
