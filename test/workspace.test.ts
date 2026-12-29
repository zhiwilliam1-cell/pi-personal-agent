import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createRegistry, defineExtension, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { workspace, fileTools } from "../src/workspace.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-"));
  const root = join(dir, "workspace");
  mkdirSync(root);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, root };
}

test("workspace limits paths, links, sizes, edits and access modes", t => {
  const { dir, root } = setup(t);
  const files = workspace(root, "write");
  const external = join(dir, "bot.json");
  writeFileSync(external, "secret");
  symlinkSync(external, join(root, "linked.json"));
  linkSync(external, join(root, "hard.json"));
  for (const name of ["../bot.json", external, ".env", "a/b.txt", "linked.json", "hard.json"]) {
    assert.throws(() => files.read(name));
    assert.throws(() => files.write(name, "changed"));
    assert.throws(() => files.edit(name, "secret", "changed"));
  }
  assert.equal(readFileSync(external, "utf8"), "secret");
  assert.throws(() => files.write("large.txt", "汉".repeat(30000)));
  files.write("记录.md", "abc abc");
  assert.throws(() => files.write("记录.md", "overwrite"));
  assert.throws(() => files.edit("记录.md", "abc", "ambiguous"));
  assert.throws(() => files.edit("记录.md", "unknown", "stale"));
  assert.deepEqual(files.list(), ["记录.md"]);
  assert.throws(() => workspace(root, "read").write("a.txt", "test"));
  assert.equal(workspace(root, "read").read("记录.md"), "abc abc");
  assert.throws(() => workspace(root, "write", () => false).read("记录.md"));
  assert.deepEqual(fileTools(root, "off"), []);
  assert.deepEqual(fileTools(root, "read").map(tool => tool.name), ["list_files", "read"]);
  symlinkSync(root, join(dir, "alias"));
  assert.throws(() => workspace(join(dir, "alias"), "read").list());
});

test("actual SDK executes create, edit, list and read with the current workspace", async t => {
  const { root } = setup(t);
  const models = createModels();
  const provider = fauxProvider();
  models.setProvider(provider.provider);
  const registry = createRegistry();
  registry.install(defineExtension({ name: "identity", tools: fileTools(root, "write") }));
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  t.after(() => harness.close(context));
  const conversation = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
  const name = "notes.md";
  const results: string[] = [];
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall("write", { name, text: "first" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("edit", { name, before: "first", after: "second" }), { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("list_files", {}), fauxToolCall("read", { name })], { stopReason: "toolUse" }),
    ({ messages }) => {
      for (const m of messages) if (m.role === "toolResult" && !m.isError) results.push(JSON.stringify(m.content));
      return fauxAssistantMessage("done");
    },
  ]);
  harness.resume();
  const input = await conversation.submit({ type: "input", content: "update" }, context);
  assert.equal((await input.wait(context)).status, "done");
  assert.equal(results.length, 4);
  assert.match(results.join(" "), /notes.md/);
  assert.match(results.join(" "), /second/);
  assert.equal(readFileSync(join(root, name), "utf8"), "second");
});
