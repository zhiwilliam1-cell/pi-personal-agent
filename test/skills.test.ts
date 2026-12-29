import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fauxProvider, fauxAssistantMessage, fauxToolCall, createModels } from "@earendil-works/pi-ai";
import { catalog } from "../src/catalog.ts";
import { resources } from "../src/skills.ts";
import { botDirectory, initBot, watchProfile } from "../src/profile.ts";
import { openAgent } from "../src/agent.ts";
import { childRunner } from "../src/tasks.ts";

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "skills-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agentDir = join(home, ".pi", "agent");
  const base = join(home, "data");
  const bot = botDirectory(base, "bot");
  initBot(bot, "bot");
  const cwd = join(bot, "workspace");
  const profile = watchProfile(bot);
  let enabled = true, access = true, selected = "";
  const local = resources({ cwd, agentDir, home, allowed: () => enabled, canRead: () => access, command: () => selected });
  function skill(root: string, name: string, description: string, manual = false) {
    const dir = join(root, "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${description}\ndisable-model-invocation: ${manual}\n---\nprivate-body-${description}`);
    return dir;
  }
  return { home, bot, cwd, base, agentDir, local, profile, skill, select: (name: string) => selected = name,
    deny: () => enabled = false, revoke: () => access = false };
}

test("Pi discovers layered skills, refreshes descriptions and respects explicit-only invocation", async t => {
  const { home, agentDir, base, bot, cwd, local, select, skill, deny, revoke } = setup(t);
  skill(agentDir, "summary", "global");
  skill(join(home, ".agents"), "brief", "shared");
  skill(join(cwd, ".pi"), "summary", "local");
  skill(bot, "manual", "hidden", true);
  writeFileSync(join(base, "AGENTS.md"), "base-marker");
  writeFileSync(join(cwd, "AGENTS.md"), "workspace-marker");
  writeFileSync(join(cwd, "AGENTS.override.md"), "override-marker");
  const index = (await local.render())!;
  assert.match(index, /base-marker[\s\S]+override-marker/);
  assert.match(index, /<description>local<\/description>/);
  assert.match(index, /shared/);
  assert.doesNotMatch(index, /workspace-marker|private-body|hidden|global/);
  assert.ok((await local.scan()).notices.some(line => line.includes("collision")));
  await assert.rejects(() => local.load("manual"));
  select("manual");
  assert.match((await local.render())!, /private-body-hidden/);
  select("");
  skill(join(cwd, ".pi"), "summary", "updated");
  assert.match(await local.load("summary"), /private-body-updated/);
  revoke();
  assert.match(await local.load("summary"), /private-body-global/);
  assert.doesNotMatch((await local.render())!, /override-marker/);
  deny();
  assert.equal(await local.render(), undefined);
  await assert.rejects(() => local.load("brief"));
});

test("references stay inside a skill and malformed, linked and oversized files cannot be loaded", async t => {
  const { bot, local, skill } = setup(t);
  const dir = skill(bot, "review", "checks");
  const refs = join(dir, "references");
  mkdirSync(refs);
  writeFileSync(join(refs, "note.md"), "checklist");
  writeFileSync(join(refs, "big.md"), "x".repeat(65537));
  symlinkSync(bot, join(dir, "assets"));
  symlinkSync(join(bot, "AGENTS.md"), join(refs, "soft.md"));
  linkSync(join(bot, "responsibilities.md"), join(refs, "hard.md"));
  const broken = skill(bot, "bad", "bad");
  writeFileSync(join(broken, "SKILL.md"), "---\nname: bad\n---\nmissing");
  assert.match(await local.load("review", "references/note.md"), /checklist/);
  for (const path of ["assets/AGENTS.md","references/soft.md","references/hard.md","references/../SKILL.md",
    "references/big.md", "/tmp/data.md", "references/a.js"]) await assert.rejects(() => local.load("review", path));
  await assert.rejects(() => local.load("bad"));
  assert.ok((await local.scan()).notices.length);
});

test("legacy personality survives upgrade and standard instructions take precedence", t => {
  const { bot, profile } = setup(t);
  renameSync(join(bot, "AGENTS.md"), join(bot, "persona.md"));
  writeFileSync(join(bot, "persona.md"), "legacy");
  assert.equal(profile().persona, "legacy");
  writeFileSync(join(bot, "AGENTS.md"), "new");
  assert.equal(profile().persona, "new");
});

test("primary and worker SDK calls load a private skill on demand while a group cannot", async t => {
  const { bot, skill, profile } = setup(t);
  skill(bot, "weekly-proof", "sample-check");
  const provider = fauxProvider();
  (catalog() as ReturnType<typeof createModels>).setProvider(provider.provider);
  const views: string[] = [];
  for (const allowed of [true, false, true]) {
    provider.appendResponses([
      input => {
        views.push(JSON.stringify(input.messages));
        return fauxAssistantMessage(fauxToolCall("load_skill", { name: "weekly-proof" }), { stopReason: "toolUse" });
      },
      input => {
        views.push(JSON.stringify(input.messages));
        return fauxAssistantMessage("ok");
      },
    ]);
  }
  for (const allowed of [true, false]) {
    const agent = await openAgent({ directory: join(bot, allowed ? "dm" : "group"), demo: false,
      profile: { ...profile(), model: "faux/faux-1" } }, {
      allowFiles: () => allowed, queue() {}, schedule() {}, history() {},
    });
    try { await agent.submit("help", "1"); } finally { await agent.close(); }
  }
  await childRunner(bot, false, profile)({ id: "worker", seq: 1, text: "help", model: "faux/faux-1", thinking: null },
    () => {}, new AbortController().signal);
  assert.equal(views.length, 6);
  for (const n of [0, 4]) {
    assert.match(views[n], /sample-check/);
    assert.doesNotMatch(views[n], /private-body/);
    assert.match(views[n + 1], /private-body-sample-check/);
  }
  assert.doesNotMatch(views[2] + views[3], /sample-check/);
});

test("Pi user settings add local skill paths and installed package skills without running extensions", async t => {
  const { agentDir, home, local, skill } = setup(t);
  const extra = skill(join(home, "extra"), "local-doc", "custom");
  const pkg = join(agentDir, "installed");
  skill(pkg, "package-doc", "installed");
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "demo", pi: { skills: ["./skills"] } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ skills: [extra], packages: ["./installed"] }));
  const result = await local.scan();
  assert.deepEqual(result.skills.map(s => s.name).sort(), ["local-doc", "package-doc"]);
});

test("explicit skill invocation works in private turns only, including after hot disable", async t => {
  const { bot, skill, profile } = setup(t);
  const { gateway } = await import("../src/gateway.ts");
  const { readFileSync } = await import("node:fs");
  skill(bot, "private-review", "manual", true);
  const sent: string[] = [];
  const app = gateway({ directory: join(bot, "terminal-demo"), demo: true, profile,
    deliver: async (_, __, text) => { sent.push(text); } });
  const message = { ts: "1", channel: "D1", thread: "", text: "/skill:private-review review" };
  try {
    app.receive({ ...message, id: "one", reason: "direct" });
    app.receive({ ...message, id: "two", reason: "mention" });
    await app.drain();
    const path = join(bot, "bot.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), skills: false }));
    app.receive({ ...message, id: "three", reason: "direct" });
    await app.drain();
    assert.deepEqual(sent, ["离线演示 · 已读取技能说明", "离线演示 · 技能不可用", "离线演示 · 技能不可用"]);
  } finally { await app.close(); }
});
