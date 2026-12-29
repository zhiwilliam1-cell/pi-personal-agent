import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gateway, type Event } from "../src/gateway.ts";
import { botDirectory, initBot, watchProfile } from "../src/profile.ts";

function setup(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "profiles-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const directory = botDirectory(base, "work");
  initBot(directory, "work");
  const file = join(directory, "bot.json");
  const config = JSON.parse(readFileSync(file, "utf8"));
  const write = (fields: object) => writeFileSync(file, JSON.stringify({ ...config, ...fields }));
  const profile = watchProfile(directory);
  return { directory, file, profile, write };
}

const dm: Event = { id: "1", text: "hello", channel: "D1", thread: "", reason: "direct", ts: "1" };

test("reload between turns keeps the last valid configuration and updates the same scoped agent", async t => {
  const { directory, file, profile, write } = setup(t);
  const opened: string[] = [];
  const seen: string[] = [];
  const app = gateway({
    directory, demo: true, profile, deliver: async () => {},
    open: async options => {
      opened.push(options.directory);
      return {
        async submit() {
          seen.push(options.profile!.name);
          return undefined;
        },
        async close() {},
      };
    },
  });
  async function turn(id: string) {
    app.receive({ ...dm, id });
    await app.drain();
  }
  await turn("1");
  writeFileSync(file, "{");
  await turn("2");
  assert.equal(profile().autoMemory, false);
  write({ name: "new", debounceMs: 100, debounceMaxMs: 1 });
  await turn("3");
  write({ name: "new", model: "missing-model" });
  await turn("4");
  write({ name: "new", thinking: "high" });
  writeFileSync(join(directory, "persona.md"), "新身份");
  await turn("5");
  await app.close();
  assert.equal(profile().persona, "新身份");
  assert.equal(profile().thinking, "high");
  assert.deepEqual(seen, ["work", "work", "work", "work", "new"]);
  // Invalid config disables memory, then valid config restores the extension.
  assert.equal(opened.length, 3);
  assert.equal(new Set(opened).size, 1);
});

test("idle checks coalesce missed periods, defer to explicit checks and only target direct messages", async t => {
  const { directory, profile, write } = setup(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const sent: string[] = [];
  const open = () => gateway({
    directory, demo: true, profile,
    deliver: async (e) => { sent.push(e.channel + "/" + e.reason); },
    open: async (_, actions) => ({
      async submit(_, id) {
        if (id === "1") actions!.schedule(180, "review");
        actions!.queue("send", "test");
        return undefined;
      },
      async close() {},
    }),
  });
  write({ fallbackWakeMinutes: 1 });
  const app = open();
  app.receive({ ...dm, id: "group", reason: "mention", channel: "C1" });
  await app.drain();
  now += 120000;
  await app.drain();
  app.receive(dm);
  await app.drain();
  now += 120000;
  await app.drain();
  assert.deepEqual(sent, ["C1/mention", "D1/direct"]);
  now += 600000; // The explicit check is already overdue by several intervals.
  await app.drain();
  assert.deepEqual(sent.slice(2), ["D1/patrol"]);
  await app.close();
  now += 600000;
  const resumed = open();
  await resumed.drain();
  await resumed.drain();
  assert.deepEqual(sent.slice(2), ["D1/patrol", "D1/patrol"]);
  write({ fallbackWakeMinutes: 0 });
  now += 600000;
  await resumed.drain();
  await resumed.close();
  assert.equal(sent.length, 4);
});

test("invalid updates revoke workspace permission until a valid profile is restored", t => {
  const { profile, file, write } = setup(t);
  assert.equal(profile().workspaceAccess, "off");
  write({ workspaceAccess: "write" });
  assert.equal(profile().workspaceAccess, "write");
  writeFileSync(file, "{");
  assert.equal(profile().workspaceAccess, "off");
  write({ workspaceAccess: "read" });
  assert.equal(profile().workspaceAccess, "read");
  write({ workspaceAccess: "admin" });
  assert.equal(profile().workspaceAccess, "off");
});

test("only direct turns may access files, including when switching between reasons in one scope", async t => {
  const { directory, profile, write } = setup(t);
  write({ workspaceAccess: "write", debounceMs: 0, debounceMaxMs: 0 });
  const permissions: boolean[] = [];
  const scopes: string[] = [];
  const origins: (string | undefined)[] = [];
  const app = gateway({
    directory, demo: true, profile, judge: async () => true, deliver: async () => {},
    open: async (_, actions) => ({
      async submit() {
        scopes.push(_.directory);
        origins.push(actions!.memorySource!());
        permissions.push(actions!.allowFiles!());
        return undefined;
      },
      async close() {},
    }),
  });
  for (const reason of ["direct", "mention", "ambient", "patrol", "direct"] as const) {
    app.receive({ ...dm, id: String(permissions.length), reason });
    await app.drain();
  }
  await app.close();
  assert.notEqual(scopes[0], scopes[1]);
  assert.equal(scopes[0], scopes[4]);
  assert.deepEqual(origins, ["0", undefined, undefined, undefined, "4"]);
  assert.deepEqual(permissions, [true, false, false, false, true]);
});
