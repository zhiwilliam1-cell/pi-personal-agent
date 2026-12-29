import type { CompactionSettings } from "@earendil-works/pi-durable";

export function compactionSettings(env: NodeJS.ProcessEnv = process.env, window?: number): CompactionSettings {
  const settings: CompactionSettings = {};
  const keys = {
    reserveTokens: "PI_RESERVE_TOKENS",
    keepRecentTokens: "PI_KEEP_RECENT_TOKENS",
    backgroundTokens: "PI_BACKGROUND_TOKENS",
  } as const;
  for (const key of Object.keys(keys) as (keyof typeof keys)[]) {
    const name = keys[key];
    const raw = env[name]?.trim();
    if (raw === undefined) continue;
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
      throw Error(`${name} 必须是非负安全整数`);
    }
    settings[key] = Number(raw);
  }
  if (window && window < 131072) {
    // Bounds for small local models. Explicit environment overrides still win.
    settings.reserveTokens ??= Math.min(16384, Math.floor(window / 8));
    settings.keepRecentTokens ??= Math.min(20000, Math.floor(window / 4));
    settings.backgroundTokens ??= Math.min(32768, Math.floor(window / 4));
  }
  return settings;
}
