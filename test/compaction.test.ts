import assert from "node:assert/strict";
import { test } from "node:test";
import { compactionSettings } from "../src/compaction.ts";

test("compaction preserves SDK defaults and accepts zero to disable background work", () => {
  assert.deepEqual(compactionSettings({}), {});
  assert.deepEqual(compactionSettings({
    PI_RESERVE_TOKENS: "32768", PI_KEEP_RECENT_TOKENS: "10000", PI_BACKGROUND_TOKENS: "0",
  }), { reserveTokens: 32768, keepRecentTokens: 10000, backgroundTokens: 0 });
  for (const n of ["", "-1", "0.1", "Infinity", "9007199254740992"]) {
    assert.throws(() => compactionSettings({ PI_BACKGROUND_TOKENS: n }), /PI_BACKGROUND_TOKENS/);
  }
});

test("small models retain headroom and explicit overrides", () => {
  assert.deepEqual(compactionSettings({}, 8192), {
    reserveTokens: 1024, keepRecentTokens: 2048, backgroundTokens: 2048,
  });
  assert.equal(compactionSettings({ PI_BACKGROUND_TOKENS: "0" }, 8192).backgroundTokens, 0);
  assert.deepEqual(compactionSettings({}, 131072), {});
});
