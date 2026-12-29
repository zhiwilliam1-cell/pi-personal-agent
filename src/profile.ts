import { instructions } from "./instructions.ts";
import type { Access } from "./workspace.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultModel, validateModels } from "./catalog.ts";

export type Profile = {
  mcp?: import("./mcp.ts").McpAccess;
  skills?: boolean;
  autoMemory?: boolean;
  workspace: string;
  workspaceAccess: Access;
  name: string;
  model: string;
  judge: string;
  thinking: "off" | "low" | "medium" | "high";
  debounceMs: number;
  debounceMaxMs: number;
  fallbackWakeMinutes: number;
  persona: string;
  responsibilities: string;
};

export function botDirectory(base: string, id: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw Error("助手编号只能使用小写字母、数字和短横线");
  return join(base, "bots", id);
}

export function initBot(directory: string, name: string, model = defaultModel(), judge = "main") {
  validateModels(model, judge);
  // Reserve a new directory before writing anything. Never replace an existing profile.
  mkdirSync(join(directory, ".."), { recursive: true, mode: 0o700 });
  mkdirSync(directory, { mode: 0o700 });
  mkdirSync(join(directory, "workspace"), { mode: 0o700 });
  mkdirSync(join(directory, "skills"), { mode: 0o700 });
  const config = {
    name, mcp: "off", workspaceAccess: "off", model, judge, thinking: "low",
    debounceMs: 3000, debounceMaxMs: 20000, fallbackWakeMinutes: 0,
  };
  const files = {
    "bot.json": JSON.stringify(config, null, 2) + "\n",
    "AGENTS.md": "用用户的语言简洁回答，明确区分事实和推测。\n",
    "responsibilities.md": "",
  };
  for (const [file, text] of Object.entries(files)) {
    writeFileSync(join(directory, file), text, { flag: "wx", mode: 0o600 });
  }
}

function readProfile(directory: string): Profile {
  const read = (name: string) => readFileSync(join(directory, name), "utf8").trim();
  let value;
  try { value = JSON.parse(read("bot.json")); } catch { throw Error("无法读取或解析 bot.json"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("bot.json 必须是对象");
  if (value.autoMemory !== undefined && typeof value.autoMemory !== "boolean") throw Error("autoMemory 无效");
  if (value.skills !== undefined && typeof value.skills !== "boolean") throw Error("skills 无效");
  if (value.mcp !== undefined && !["off", "private", "workers"].includes(value.mcp)) throw Error("mcp 无效");
  const fields = ["mcp", "skills", "autoMemory", "workspaceAccess", "judge", "name", "model", "thinking", "debounceMs", "debounceMaxMs", "fallbackWakeMinutes"];
  if (Object.keys(value).some(k => !fields.includes(k))) throw Error("bot.json 包含未知字段");
  if (typeof value.name !== "string" || !value.name.trim()) throw Error("name 不能为空");
  if (!["off", "low", "medium", "high"].includes(value.thinking)) throw Error("thinking 无效");
  for (const k of ["debounceMs", "debounceMaxMs", "fallbackWakeMinutes"]) {
    if (!Number.isSafeInteger(value[k]) || value[k] < 0) throw Error(k + " 必须是非负整数");
  }
  if (value.debounceMaxMs < value.debounceMs || value.debounceMaxMs > 600000) throw Error("debounceMaxMs 无效");
  if (value.fallbackWakeMinutes > 43200) throw Error("巡视间隔不能超过 30 天");
  const workspaceAccess = value.workspaceAccess === undefined ? "off" : value.workspaceAccess;
  if (!["off", "read", "write"].includes(workspaceAccess)) throw Error("workspaceAccess 无效");
  return { ...value, judge: value.judge === undefined ? "main" : value.judge, workspaceAccess, workspace: join(directory, "workspace"), persona: instructions(directory, true)?.text ?? "", responsibilities: read("responsibilities.md") };
}

export function watchProfile(directory: string, online = false) {
  let active: Profile | undefined;
  let error = "";
  function refresh(): Profile {
    try {
      const next = readProfile(directory);
      validateModels(next.model, next.judge, online);
      if (!active || JSON.stringify(next) !== JSON.stringify(active)) active = next;
      if (error) console.error("助手配置已恢复");
      error = "";
      return active;
    } catch (cause) {
      if (!active) throw cause;
      // Retain the previous identity, but never prolong file access on a bad update.
      if (active.workspaceAccess !== "off" || active.autoMemory !== false || active.skills !== false || active.mcp !== "off")
        active = { ...active, workspaceAccess: "off", mcp: "off", autoMemory: false, skills: false };
      const message = cause instanceof Error ? cause.message : "配置错误";
      if (message !== error) console.error("沿用上次有效配置，文件、技能、记忆和 MCP 权限已关闭", message);
      error = message;
      return active;
    }
  }
  refresh();
  return refresh;
}

export type ProfileSource = ReturnType<typeof watchProfile>;
