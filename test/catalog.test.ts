import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { modelList, modelRef, validateModels } from "../src/catalog.ts";

test("old OpenAI IDs, nested model IDs and classifier-only judges", () => {
  assert.deepEqual(modelRef("gpt-5.4-mini"), { provider: "openai", modelId: "gpt-5.4-mini" });
  assert.deepEqual(modelRef("local/team/model"), { provider: "local", modelId: "team/model" });
  const judge = modelList("typesafe").find(row => row.endsWith("\tclassifier"))!.split("\t")[0];
  validateModels("gpt-5.4-mini", judge);
  assert.throws(() => validateModels(judge, "main"));
  assert.throws(() => validateModels("gpt-5.4-mini", "unknown/foo"));
});

test("Pi models.json routes the assistant and the optional judge separately", { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), "model-routing-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const mock = join(home, "mock.mjs");
  const log = join(home, "requests");
  writeFileSync(mock, `
    import { appendFileSync } from "node:fs";
    globalThis.fetch = async (input, init) => {
      const req = new Request(input, init);
      const { model } = await req.json();
      appendFileSync(${JSON.stringify(log)}, req.url + " " + model + "\\n");
      const chunk = (delta, finish_reason) => "data: " + JSON.stringify({
        id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }],
      }) + "\\n\\n";
      const body = chunk({ role: "assistant", content: model === "small" ? "YES" : "local reply" }, null)
        + chunk({}, "stop") + "data: [DONE]\\n\\n";
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
  `);
  writeFileSync(log, "");
  const dir = join(home, ".pi", "agent");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models.json"), JSON.stringify({
    providers: { local: {
      api: "openai-completions", baseUrl: "http://127.0.0.1:54321/v1",
      apiKey: "local-test-only", models: ["team/main", "small"].map(id => ({ id, contextWindow: 8192, maxTokens: 512 })),
    } },
  }));
  const run = (args: string[]) => promisify(execFile)(process.execPath, ["--import", mock, ...args], {
    timeout: 10000, env: { HOME: home, PATH: process.env.PATH },
  });
  const list = await run(["src/main.ts", "--models", "--provider", "local"]);
  assert.match(list.stdout, /local\/team\/main/);
  assert.doesNotMatch(list.stdout, /local-test-only/);
  const flags = ["src/main.ts", "--bot", "test"];
  await run([...flags, "--init", "--model", "local/team/main", "--judge", "local/small"]);
  assert.equal(readFileSync(log, "utf8"), "");
  const reply = await run([...flags, "hello"]);
  assert.match(reply.stdout, /local reply/);
  const check = await run(["--input-type=module", "-e", `
    import { openCatalog, closeCatalog } from "./src/catalog.ts";
    import { createJudge } from "./src/bot.ts";
    await openCatalog();
    console.log(await createJudge(false, "answer", "local/team/main", "local/small")("help"));
    console.log(createJudge(false, "answer", "local/team/main", "off") === undefined);
    await closeCatalog();
  `]);
  assert.equal(check.stdout.trim(), "true\ntrue");
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
    "http://127.0.0.1:54321/v1/chat/completions team/main",
    "http://127.0.0.1:54321/v1/chat/completions small",
  ]);
});
