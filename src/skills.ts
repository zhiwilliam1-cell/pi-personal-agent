import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { DefaultPackageManager, SettingsManager, formatSkillsForPrompt, getAgentDir, loadSkills, type Skill } from "@earendil-works/pi-coding-agent";
import { defineTool, section } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { instructions } from "./instructions.ts";
import { workspace } from "./workspace.ts";

type Settings = {
  cwd: string;
  canRead(): boolean;
  allowed(): boolean;
  command?(): string | undefined;
  home?: string;
  agentDir?: string;
};

function directory(root: string, ...parts: string[]) {
  let path = root;
  for (const part of ["", ...parts]) {
    path = join(path, part);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory()) throw Error("需要普通目录");
  }
  return path;
}

export function resources(settings: Settings) {
  const cwd = resolve(settings.cwd);
  const bot = dirname(cwd);
  const bots = dirname(bot);
  const shared = basename(bots) === "bots" ? [dirname(bots), bots] : [];
  const home = settings.home ?? homedir();
  const agentDir = settings.agentDir ?? getAgentDir();
  let warning = "";

  async function scan() {
    if (!settings.allowed()) throw Error("当前会话不能使用技能");
    const paths = new Set<string>();
    const notices: string[] = [];
    const context: { name: string; text: string }[] = [];
    const local = settings.canRead();
    const roots = [...shared, bot, ...(local ? [cwd] : [])];
    function attempt(path: string, fn: () => void) {
      try { fn(); } catch { notices.push("跳过无效或不可读的资源 " + path); }
    }
    for (const root of [agentDir, ...shared, ...(local ? [cwd] : [])]) {
      attempt(root, () => {
        if (!directory(root)) return;
        const file = instructions(root);
        if (file?.text) context.push(file);
      });
    }
    // Give Pi an explicit file list. Its recursive scanner follows links.
    let remaining = 1024;
    function addFile(path: string) {
      if (paths.size >= 512) throw Error();
      const info = lstatSync(path);
      if (!info.isFile() || info.nlink !== 1 || info.size > 65536) throw Error();
      paths.add(path);
    }
    function walk(root: string, depth: number) {
      if (--remaining < 0 || depth > 10) return;
      const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      const declared = entries.some(e => e.name === "SKILL.md");
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        if (declared && entry.name !== "SKILL.md") continue;
        const path = join(root, entry.name);
        if (entry.isSymbolicLink()) { notices.push("跳过链接 " + path); continue; }
        if (entry.isDirectory()) attempt(path, () => walk(path, depth + 1));
        else if (entry.isFile() && (declared || depth === 0 && entry.name.endsWith(".md"))) {
          if (paths.size >= 512) { notices.push("技能文件数量超过限制"); break; }
          attempt(path, () => addFile(path));
        }
      }
    }
    function add(root: string, ...parts: string[]) {
      attempt(join(root, ...parts), () => {
        const folder = directory(root, ...parts);
        if (folder) walk(folder, 0);
      });
    }
    for (const root of roots.reverse()) {
      add(root, ".agents", "skills");
      add(root, ".pi", "skills");
      if (root === bot) add(root, "skills");
    }
    add(agentDir, "skills");
    add(home, ".agents", "skills");
    if (remaining < 0) notices.push("技能目录数量超过限制");
    // Only resolve user-configured resources. Do not run extensions, install packages
    // or trust workspace settings that can point outside the project.
    try {
      if (directory(agentDir) && lstatSync(join(agentDir, "settings.json"), { throwIfNoEntry: false })) {
        const { skills, packages } = JSON.parse(workspace(agentDir, "read").read("settings.json"));
        if (skills?.length || packages?.length) {
          const settingsManager = SettingsManager.inMemory({ skills, packages }, { projectTrusted: false });
          const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
          const resolved = await manager.resolve(async () => "skip");
          for (const item of resolved.skills) {
            if (item.metadata.scope !== "user") continue;
            if (!item.enabled) paths.delete(item.path);
            else if (item.metadata.source !== "auto") attempt(item.path, () => {
              const root = item.metadata.packageRoot ?? [agentDir, home].find(base =>
                item.path.startsWith(base + sep)) ?? dirname(item.path);
              const parts = relative(root, dirname(item.path)).split(sep);
              if (parts.includes("..") || !directory(root, ...parts)) throw Error();
              addFile(item.path);
            });
          }
        }
      }
    } catch { notices.push("无法解析 Pi 用户技能配置"); }
    if (!settings.allowed()) throw Error("技能权限已关闭");
    const result = loadSkills({ cwd, agentDir, skillPaths: [...paths], includeDefaults: false });
    for (const d of result.diagnostics) notices.push([d.type, d.path, d.collision?.name].filter(Boolean).join(" "));
    return { skills: result.skills, context, notices };
  }

  function read(skill: Skill, file?: string) {
    if (!settings.allowed()) throw Error("技能权限已关闭");
    if (!file || file === "SKILL.md") return workspace(skill.baseDir, "read").read(basename(skill.filePath));
    const parts = file.split("/");
    const name = parts.pop()!;
    if (basename(skill.filePath) !== "SKILL.md" || !["references", "assets"].includes(parts[0]) ||
        parts.length > 8 || parts.some(p => !/^[\p{L}\p{N}_-]+$/u.test(p))) throw Error("技能资料路径无效");
    const folder = directory(skill.baseDir, ...parts);
    if (!folder) throw Error("找不到资料目录");
    return workspace(folder, "read").read(name);
  }
  async function load(name: string, file?: string) {
    const skill = (await scan()).skills.find(s => s.name === name);
    if (!skill || (skill.disableModelInvocation && settings.command?.() !== name)) throw Error("未找到可用技能");
    return read(skill, file);
  }
  async function render() {
    if (!settings.allowed()) return;
    const { skills, context, notices } = await scan();
    const signature = notices.join("\n");
    if (signature && warning !== signature) console.error("技能加载提示", notices.length, "项，请使用 --skills 查看");
    warning = signature;
    const lines: string[] = [];
    if (context.length) lines.push("<project_context>", ...context.map(c => c.text.slice(0, 8000)), "</project_context>");
    const available: Skill[] = [];
    let budget = 16000;
    for (const skill of skills) {
      if (skill.disableModelInvocation) continue;
      const cost = skill.name.length + skill.description.length + 120;
      if (budget < cost) continue;
      budget -= cost;
      available.push({ ...skill, filePath: "skill:" + skill.name });
    }
    const formatted = formatSkillsForPrompt(available, "indirect");
    if (formatted) lines.push("Use load_skill with the skill name, and optional relative references/ or assets/ file.",
      formatted.slice(formatted.indexOf("<available_skills>")));
    const command = settings.command?.();
    if (command) {
      const selected = skills.find(s => s.name === command);
      if (selected) lines.push("User-selected skill", read(selected));
      else lines.push("Requested skill unavailable. Tell the user.");
    }
    return lines.join("\n") || undefined;
  }
  return {
    scan, load, render,
    prompt: section("resources", async () => {
      // A thrown section keeps its previous value in the SDK. Explicitly remove stale instructions.
      try { return await render(); } catch { return undefined; }
    }, { tag: false }),
    tool: defineTool({
      name: "load_skill", description: "Read the named skill, or a relative text file under its references/ or assets/.",
      parameters: obj({ name: str(), file: opt(str()) }), replay: "safe",
      execute: async ({ name, file }) => ({ output: [{ type: "text", text: await load(name, file) }] }),
    }),
  };
}
