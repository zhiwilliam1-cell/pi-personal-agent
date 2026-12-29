import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, rmSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { memory, privateMemory } from "../src/memory.ts";
import { messaging } from "../src/tools.ts";

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("source, expiry, isolation, external edits and forget survive reopening", t => {
  const dir = temp(t);
  let day = "2026-01-01";
  const open = () => memory(dir, false, () => "event-1", () => new Date(day));
  open().save("trip", "Paris", day);
  assert.equal(open().get("trip").origin, "event-1");
  assert.throws(() => memory(dir, true, () => "demo").get("trip"));
  assert.throws(() => memory(temp(t), false, () => "other").get("trip"));
  const path = join(dir, "memory", "trip.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("Paris", "Lyon"));
  assert.match(open().rebuild().content, /Lyon/);
  day = "2026-01-02";
  assert.throws(() => open().get("trip"), /过期/);
  assert.equal(open().rebuild().expired, 1);
  assert.doesNotMatch(open().rebuild().content, /Lyon/);
  open().save("trip", "Rome");
  assert.equal(open().get("trip").text, "Rome");
  open().forget("trip");
  assert.throws(() => open().get("trip"));
  assert.doesNotMatch(open().rebuild().content, /Rome/);
});

test("memory fails closed on permission changes, invalid paths, links and corrupt data", t => {
  const dir = temp(t);
  let source: string | undefined = "private";
  const store = memory(dir, false, () => source);
  store.save("fact", "safe");
  for (const key of ["../escape", "memory", "a/b", "CON"]) assert.throws(() => store.save(key, "x"));
  assert.throws(() => store.save("fact", "x", "2099-02-29"));
  symlinkSync(join(dir, "memory", "fact.md"), join(dir, "memory", "alias.md"));
  assert.throws(() => store.get("alias"));
  assert.throws(() => store.save("alias", "override"));
  writeFileSync(join(dir, "memory", "broken.md"), "corrupt");
  assert.equal(store.rebuild().invalid, 1);
  assert.throws(() => store.forget("broken"));
  source = undefined;
  for (const action of [store.rebuild, () => store.get("fact"), () => store.save("fact", "x"), () => store.forget("fact")])
    assert.throws(action, /私人/);
});

test("SDK reloads the handoff and private index after reset and SQLite restart", async t => {
  const dir = temp(t);
  const models = createModels();
  const provider = fauxProvider();
  models.setProvider(provider.provider);
  let source: string | undefined = "owner";
  async function run() {
    const registry = createRegistry();
    const mem = privateMemory(dir, false, () => source);
    registry.install(defineExtension({ name: "identity", tools: mem.tools, sections: [mem.prompt] }));
    registry.install(messaging({ queue() {}, history() {}, schedule() {} }, () => root));
    const storage = await openNodeSqliteStorage(join(dir, "agent.sqlite"), { prefix: "pi_" });
    const harness = await Harness.open(storage, { models, registry }, context);
    const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    harness.resume();
    try {
      const turn = await root.submit({ type: "input", content: "test" }, context);
      return await turn.wait(context);
    } finally { await harness.close(context); }
  }
  let prompt = "", messages = "";
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall("memory_save", { id: "color", text: "indigo" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("context_reset", { note: "finish report" }), { stopReason: "toolUse" }),
    input => {
      prompt = JSON.stringify(input);
      messages = JSON.stringify(input.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  assert.equal((await run()).status, "unanswered");
  await run();
  assert.match(prompt, /indigo/);
  assert.match(messages, /finish report/);
  source = undefined;
  provider.setResponses([input => {
    prompt = JSON.stringify(input);
    return fauxAssistantMessage("ignored");
  }]);
  await run();
  // A removed section is a patch. The historical prompt is still in SQLite.
  assert.match(prompt, /"private_memory":(?:null|"<private_memory>[^"]*<\/private_memory>")/);
});
