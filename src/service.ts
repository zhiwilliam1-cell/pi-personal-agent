import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, win32, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectBot } from "./control.ts";
import { botDirectory } from "./profile.ts";

const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const unitArg = (s: string) => '"' + s.replaceAll("\\", "\\\\").replaceAll('"', '\\"')
  .replaceAll("%", "%%").replaceAll("$", "$$$$") + '"';

type Options = {
  base: string; bot: string; demo: boolean; platform: NodeJS.Platform;
  node: string; script: string; home: string; uid?: number; user?: string;
};
type Command = [string, ...string[]];
type Plan = {
  id: string; path: string; content: string; marker: string;
  install: Command[]; start: Command[]; stop: Command[]; uninstall: Command[]; status: Command;
};

export function servicePlan(o: Options): Plan {
  const path = o.platform === "win32" ? win32 : posix;
  botDirectory(o.base, o.bot);
  const dir = path.join(o.base, "bots", o.bot);
  const args = [o.node, o.script, "--data-dir", o.base, "--bot", o.bot, "--serve"];
  if (o.demo) args.push("--demo");
  if (args.some(arg => /[\x00-\x1f]/.test(arg)) ||
      ![o.node, o.script, o.base, o.home].every(item => path.isAbsolute(item))) throw Error("服务需要有效的绝对路径");
  const id = "local.pi-personal-agent." + o.bot + "." + createHash("sha256").update(dir).digest("hex").slice(0, 12);
  const marker = "Pi Personal Agent " + id;
  if (o.platform === "darwin") {
    if (o.uid === undefined) throw Error("无法确定登录用户");
    const domain = "gui/" + o.uid;
    const file = path.join(o.home, "Library", "LaunchAgents", id + ".plist");
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${id}</string>
<key>ProcessType</key><string>Background</string>
<key>ProgramArguments</key><array>${args.map(a => "<string>" + xml(a) + "</string>").join("")}</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>60</integer>
<key>StandardErrorPath</key><string>${xml(path.join(dir, "service.log"))}</string>
</dict></plist>\n`;
    const load: Command = ["launchctl", "bootstrap", domain, file];
    const unload: Command = ["launchctl", "bootout", domain + "/" + id];
    return { id, path: file, content, marker: "<string>" + id + "</string>",
      install: [load], start: [load], stop: [unload], uninstall: [unload],
      status: ["launchctl", "print", domain + "/" + id] };
  }
  if (o.platform === "linux") {
    const file = path.join(o.home, ".config/systemd/user", id + ".service");
    const unit = id + ".service";
    const system = (...args: string[]): Command => ["systemctl", "--user", ...args];
    const content = `[Unit]
Description=${marker}

[Service]
Type=simple
ExecStart=${args.map(unitArg).join(" ")}
Restart=on-failure
RestartSec=60
UMask=0077

[Install]
WantedBy=default.target
`;
    return { id, path: file, content, marker,
      install: [system("daemon-reload"), system("enable", "--now", unit)],
      start: [system("start", unit)], stop: [system("stop", unit)],
      uninstall: [system("disable", "--now", unit)], status: system("is-active", unit) };
  }
  if (o.platform !== "win32" || !o.user) throw Error("当前平台缺少可用的用户服务管理器");
  const file = path.join(dir, id + ".xml");
  const task = (...args: string[]): Command => ["schtasks.exe", ...args, "/TN", id];
  const user = xml(o.user);
  const quoted = args.slice(1).map(a => '"' + a.replace(/(\\+)$/, "$1$1") + '"').join(" ");
  const content = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><Description>${marker}</Description></RegistrationInfo>
<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>${user}</UserId></LogonTrigger></Triggers>
<Principals><Principal id="User"><UserId>${user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings>
<Actions Context="User"><Exec><Command>${xml(o.node)}</Command><Arguments>${xml(quoted)}</Arguments></Exec></Actions>
</Task>\n`;
  const start = task("/Run");
  return { id, path: file, content, marker, install: [task("/Create", "/XML", file), start],
    start: [start], stop: [task("/End")], uninstall: [task("/Delete", "/F")], status: task("/Query", "/XML") };
}

function execute([bin, ...args]: Command) {
  const result = spawnSync(bin, args, { encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw result.error;
  return { ok: result.status === 0, output: result.stdout, error: result.stderr };
}

export function applyService(plan: Plan, action: string, run = execute) {
  if (action === "preview") return plan.content;
  if (!["install", "start", "stop", "status", "uninstall"].includes(action)) throw Error("未知的服务命令");
  const windows = plan.path.endsWith(".xml");
  const mac = plan.path.endsWith(".plist");
  const encoding = windows ? "utf16le" : "utf8";
  const installed = existsSync(plan.path);
  if (installed && (!lstatSync(plan.path).isFile() || !readFileSync(plan.path, encoding).includes(plan.marker))) {
    throw Error("服务定义不属于当前助手，拒绝操作");
  }
  function requireSuccess(command: Command) {
    const result = run(command);
    if (!result.ok) throw Error(result.error.trim() || "服务管理器操作失败");
  }
  if (action === "install") {
    if (installed || run(plan.status).ok) throw Error("服务已存在，请先检查状态");
    mkdirSync(dirname(plan.path), { recursive: true, mode: 0o700 });
    writeFileSync(plan.path, (windows ? "\uFEFF" : "") + plan.content, { encoding, flag: "wx", mode: 0o600 });
    try {
      for (const command of plan.install) requireSuccess(command);
    } catch (cause) {
      // Never delete an existing task. Retain the definition when we cannot
      // establish whether registration succeeded, so uninstall can be retried.
      const probe = run(plan.status);
      if (!probe.ok && (mac || windows)) unlinkSync(plan.path);
      if (!windows && !mac) {
        const disabled = run(plan.uninstall[0]);
        if (disabled.ok) {
          unlinkSync(plan.path);
          run(["systemctl", "--user", "daemon-reload"]);
        }
      }
      throw cause;
    }
    return "已注册并请求启动 " + plan.id;
  }
  if (!installed) {
    if (action === "status") return "未安装";
    throw Error("没有找到该助手的服务定义");
  }
  const status = run(plan.status);
  if (windows && (!status.ok || !status.output.replaceAll("\0", "").includes(plan.marker))) {
    throw Error("无法确认任务归属，拒绝操作");
  }
  if (action === "status") return status.ok ? (windows ? "已注册" : "已加载") : "未加载或服务管理器不可用";
  if (action === "start" && mac && status.ok) {
    requireSuccess(["launchctl", "kickstart", plan.status[2]]);
  } else if (!(mac && !status.ok && action !== "start")) {
    for (const command of plan[action as "start" | "stop" | "uninstall"]) requireSuccess(command);
  }
  if (action === "uninstall") {
    unlinkSync(plan.path);
    if (!mac && !windows) requireSuccess(["systemctl", "--user", "daemon-reload"]);
    return "已移除服务，保留助手资料";
  }
  return action === "start" ? "已请求启动" : "已请求停止";
}

export function service(base: string, bot: string, demo: boolean, action: string) {
  const directory = botDirectory(base, bot);
  const plan = servicePlan({
    base, bot, demo, platform: process.platform, home: homedir(), uid: process.getuid?.(),
    user: [process.env.USERDOMAIN, process.env.USERNAME].filter(Boolean).join("\\"),
    node: process.execPath, script: fileURLToPath(new URL("./main" + (import.meta.url.endsWith(".ts") ? ".ts" : ".js"), import.meta.url)),
  });
  if (action === "install" && inspectBot(directory).state !== "stopped") throw Error("请先停止当前助手");
  return applyService(plan, action);
}
