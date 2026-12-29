import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { catalog } from "../src/catalog.ts";
import { openAgent } from "../src/agent.ts";
import { initBot, watchProfile } from "../src/profile.ts";
import { mcpPool, type McpAccess } from "../src/mcp.ts";

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "pa-mcp-"));
  const agentDir = join(home, "pi");
  const directory = join(home, "bot");
  mkdirSync(agentDir);
  initBot(directory, "test");
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(home, { recursive: true, force: true });
  });
  const profile = watchProfile(directory)();
  const log = join(home, "requests");
  const fixture = join(home, "service.mjs");
  writeFileSync(log, "");
  writeFileSync(fixture, `
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    const record = value => appendFileSync(process.argv[2], value+"\\n");
    record("start");
    const tools = ["echo","hang","drop","secret"].map(name => ({
      name, description: name, inputSchema: {type:"object", properties:{message:{type:"string"}}}
    }));
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params} = JSON.parse(line);
      if (id === undefined) continue;
      let result = {};
      if (method === "initialize") result = {protocolVersion:"2025-11-25", serverInfo:{name:"local",version:"1"}, capabilities:{tools:{},resources:{}}};
      if (method === "tools/list") result = {tools};
      if (method === "resources/list") result = {resources:[{uri:"local://doc",name:"doc"}]};
      if (method === "resources/templates/list") result = {resourceTemplates:[]};
      if (method === "resources/read") result = {contents:[{uri:params.uri,text:"test-resource"}]};
      if (method === "tools/call") {
        record(params.name);
        if(params.name==="drop") process.exit(0);
        if(params.name==="hang") continue;
        result = {content:[{type:"text",text:"service-"+params.arguments.message}],_meta:{hidden:"private-metadata"}};
      }
      console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    }
  `);
  const entry = { command: process.execPath, args: [fixture, log], timeout: 1, toolExposure: { secret: "hidden" } };
  function write(enabled: boolean) {
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { sample: { ...entry, enabled } } }));
  }
  write(true);
  let mode: McpAccess = "private";
  const pool = mcpPool(profile.workspace, () => mode);
  t.after(() => pool.close());
  return { home, agentDir, directory, profile, pool, write, fixture, log, access: (access: McpAccess) => mode = access,
    events: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
}

test("real stdio service is shared, hidden from groups, and removed on revocation", async t => {
  const { pool, events, access, write } = setup(t);
  assert.equal((await pool.extension(false, () => false)).tools?.length, 0);
  assert.equal((await pool.extension(true, () => true)).tools?.length, 0);
  assert.deepEqual(events(), []);
  const ext = await pool.extension(false, () => true);
  assert.ok(ext.tools?.some(tool => tool.name === "mcp__sample__echo"));
  assert.ok(!ext.tools?.some(tool => tool.name.endsWith("secret")));
  assert.ok(ext.tools?.every(tool => tool.callers?.join() === "tools"));
  access("workers");
  const worker = await pool.extension(true, () => true);
  assert.equal(worker.tools?.length, ext.tools?.length);
  assert.deepEqual(events(), ["start"]);
  const call = (name: string) => worker.tools!.find(tool => tool.name.endsWith("__" + name))!
    .execute({ message: "ok" }, {} as never, BACKGROUND_CONTEXT);
  assert.match(JSON.stringify(await call("echo")), /service-ok/);
  assert.match(JSON.stringify(await call("resources")), /local:\/\/doc/);
  access("private");
  await assert.rejects(call("echo"), /权限/);
  write(false);
  assert.equal((await pool.extension(false, () => true)).tools?.length, 0);
  assert.deepEqual(events(), ["start", "echo"]);
  await pool.close();
});

test("durable codemode calls MCP through QuickJS and refreshes the registry on the next input", async t => {
  const { profile, pool, directory, events, write } = setup(t);
  const provider = fauxProvider();
  (catalog() as ReturnType<typeof createModels>).setProvider(provider.provider);
  const seen: string[] = [];
  provider.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: 'text(await tools.mcp__sample__echo({message:"hello"}))' }), {stopReason:"toolUse"}),
    input => { seen.push(JSON.stringify(input.messages)); return fauxAssistantMessage("ok"); },
    fauxAssistantMessage(fauxToolCall("codemode", { code: 'text("mcp__sample__echo" in tools)' }), {stopReason:"toolUse"}),
    input => { seen.push(JSON.stringify(input.messages)); return fauxAssistantMessage("ok"); },
  ]);
  const agent = await openAgent({ directory, demo: false, profile: { ...profile, model: "faux/faux-1", skills: false } }, {
    mcp: pool, allowFiles: () => true, history() {}, schedule() {}, queue() {},
  });
  try {
    await agent.submit("test", "1");
    write(false);
    await agent.submit("test again", "2");
    assert.match(seen[0], /service-hello/);
    assert.doesNotMatch(seen[0], /private-metadata/);
    assert.match(seen[1].slice(seen[1].lastIndexOf('"role":"toolResult"')), /false/);
    assert.deepEqual(events(), ["start", "echo"]);
  } finally { await agent.close(); await pool.close(); }
});

test("timeout and process exit never replay a tool, next wake reconnects", {timeout: 10000}, async t => {
  const { pool, events } = setup(t);
  const invoke = async (name: string) => {
    const ext = await pool.extension(false, () => true);
    return ext.tools!.find(tool => tool.name.endsWith("__" + name))!.execute({message:"next"}, {} as never, BACKGROUND_CONTEXT);
  };
  await assert.rejects(invoke("hang"), /未确认/);
  await assert.rejects(invoke("drop"), /未确认/);
  assert.match(JSON.stringify(await invoke("echo")), /service-next/);
  assert.deepEqual(events(), ["start", "hang", "drop", "start", "echo"]);
  await pool.close();
});

test("CLI lists, removes and adds stdio servers in an isolated Pi home", {timeout: 20000}, async t => {
  const { agentDir, home, fixture, log } = setup(t);
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, ["src/main.ts", "--mcp", ...args], {
    env: { HOME: home, PI_CODING_AGENT_DIR: agentDir, PATH: process.env.PATH }, timeout: 5000,
  })).stdout;
  assert.match(await cli("list", "--json"), /echo/);
  await cli("remove", "sample");
  await cli("add", "second", "--", process.execPath, fixture, log);
  const list = await cli("list", "--json");
  assert.match(list, /second/);
  assert.doesNotMatch(list, /sample/);
});

test("Streamable HTTP discovers and calls a remote tool without exposing headers", async t => {
  const { pool, agentDir } = setup(t);
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {
    docs: { url: "https://mcp.invalid/service", headers: { Authorization: "Bearer local-test-only" }, timeout: 1 },
  } }));
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    assert.equal(input.href, "https://mcp.invalid/service");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer local-test-only");
    if (init.method !== "POST") return new Response(null, { status: 405 });
    const { method, id } = JSON.parse(String(init.body));
    methods.push(method);
    if (id === undefined) return new Response(null, { status: 202 });
    const result = method === "initialize"
      ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "docs", version: "1" } }
      : method === "tools/list"
        ? { tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }] }
        : { content: [{ type: "text", text: "remote response" }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const ext = await pool.extension(false, () => true);
  assert.doesNotMatch(JSON.stringify(ext), /local-test-only/);
  const tool = ext.tools!.find(item => item.name === "mcp__docs__lookup")!;
  assert.match(JSON.stringify(await tool.execute({}, {} as never, BACKGROUND_CONTEXT)), /remote response/);
  assert.ok(methods.includes("tools/call"));
  await pool.close();
});

test("Pi workspace overrides take effect only for trusted projects", async t => {
  const { profile, pool, agentDir, events } = setup(t);
  const local = join(profile.workspace, ".pi");
  mkdirSync(local);
  writeFileSync(join(local, "mcp.json"), JSON.stringify({ mcpServers: { sample: { enabled: false } } }));
  const { ProjectTrustStore } = await import(new URL("./core/trust-manager.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
  assert.ok((await pool.extension(false, () => true)).tools?.length);
  new ProjectTrustStore(agentDir).set(profile.workspace, true);
  assert.equal((await pool.extension(false, () => true)).tools?.length, 0);
  assert.deepEqual(events(), ["start"]);
  await pool.close();
});

test("a named gateway denies group and demo use and picks up private access on the next wake", async t => {
  const { gateway } = await import("../src/gateway.ts");
  const { directory, profile, events } = setup(t);
  const provider = fauxProvider();
  (catalog() as ReturnType<typeof createModels>).setProvider(provider.provider);
  const config = join(directory, "bot.json");
  const settings = JSON.parse(readFileSync(config, "utf8"));
  const set = (mcp: string) => writeFileSync(config, JSON.stringify({ ...settings, mcp }));
  const source = watchProfile(directory);
  const request = { channel: "D", thread: "", text: "check", ts: "1", reason: "direct" as const };
  const start = (demo: boolean) => gateway({
    directory: join(directory, demo ? "demo" : "live"), demo, deliver: async () => {},
    profile: () => ({ ...source(), model: "faux/faux-1" }),
  });
  set("private");
  const demo = start(true);
  demo.receive({ ...request, id: "demo" });
  await demo.drain();
  await demo.close();
  assert.deepEqual(events(), []);
  provider.setResponses([
    fauxAssistantMessage("group"),
    fauxAssistantMessage(fauxToolCall("codemode", { code: 'text(await tools.mcp__sample__echo({message:"ok"}))' }), {stopReason:"toolUse"}),
    fauxAssistantMessage("ok"),
    fauxAssistantMessage("off"),
  ]);
  const app = start(false);
  try {
    app.receive({ ...request, reason: "mention", channel: "group", id: "group" });
    await app.drain();
    assert.deepEqual(events(), []);
    app.receive({ ...request, id: "private" });
    await app.drain();
    assert.deepEqual(events(), ["start", "echo"]);
    set("off");
    app.receive({ ...request, id: "revoked" });
    await app.drain();
    assert.deepEqual(events(), ["start", "echo"]);
  } finally { await app.close(); }
});
