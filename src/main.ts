import { closeCatalog, modelList, openCatalog, refreshProvider } from "./catalog.ts";
import { supervise } from "./supervisor.ts";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { terminal } from "./terminal.ts";
import { botDirectory, initBot, watchProfile } from "./profile.ts";
import { inspectBot, managed } from "./control.ts";
import { ask } from "./agent.ts";

const usage = '用法：npm start -- [--models [--provider 名称 [--refresh]]] [--bot 编号] [--page publish|list|share|unshare|revoke|secret|cancel-secret] [--routine add|list|remove|look 或 --wake] [--mcp add|remove|list|login|logout] [--skills [--id 技能名]] [--tasks [--id 任务编号]] [--memory list|get|save|forget|rebuild [--expires YYYY-MM-DD]] [--service preview|install|status|start|stop|uninstall] [--model 模型] [--judge main|off|模型] [--init | --check-bot | --status | --stop | --activity] [--demo] [--interactive | --slack | --telegram | --discord | --events | --serve | --chat [--browser|--link|--links|--unlink 编号] | --replies] [--data-dir 目录] [--id 请求编号] "消息"';

async function main() {
  const args = process.argv.slice(2);
  const mode = args.findIndex(arg => ["--page", "--routine", "--wake", "--mcp", "--"].includes(arg));
  if (args[mode] === "--page" || args[mode] === "--routine" || args[mode] === "--wake") {
    const { values } = parseArgs({ args: args.slice(0, mode), options: {
      bot: { type: "string" }, "data-dir": { type: "string" }, demo: { type: "boolean", default: false },
    } });
    if (!values.bot || values["data-dir"]?.trim() === "") throw Error(usage);
    const directory = botDirectory(resolve(values["data-dir"] ?? join(homedir(), ".personal-agent")), values.bot);
    if (!lstatSync(join(directory, "bot.json"), { throwIfNoEntry: false })?.isFile()) throw Error("找不到助手");
    if (args[mode] === "--page") {
      const { pageCommand } = await import("./pages.ts");
      return console.log(JSON.stringify(await pageCommand(directory, values.demo, args.slice(mode+1)), null, 2));
    }
    if (args.includes("--model")) await openCatalog();
    const { scheduleCommand } = await import("./schedule-cli.ts");
    console.log(JSON.stringify(scheduleCommand(directory, values.demo, args[mode], args.slice(mode + 1)), null, 2));
    return;
  }
  const command = args.indexOf("--mcp");
  if (command >= 0 && !args.slice(0, command).includes("--")) {
    const prefix = parseArgs({
      args: args.slice(0, command),
      options: { bot: { type: "string" }, "data-dir": { type: "string" } },
    }).values;
    const mcpArgs = args.slice(command + 1);
    const base = resolve(prefix["data-dir"] ?? join(homedir(), ".personal-agent"));
    const flags = mcpArgs.includes("--") ? mcpArgs.slice(0, mcpArgs.indexOf("--")) : mcpArgs;
    if (prefix["data-dir"]?.trim() === "" || prefix.bot === "" ||
        (!prefix.bot && (prefix["data-dir"] !== undefined || flags.includes("-l") || flags.includes("--local")))) throw Error(usage);
    const cwd = prefix.bot ? join(botDirectory(base, prefix.bot), "workspace") : process.cwd();
    if (prefix.bot && (!lstatSync(cwd, { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(join(cwd, "..", "bot.json"), { throwIfNoEntry: false })?.isFile())) throw Error("找不到助手工作目录");
    const { mcpCommand } = await import("./mcp.ts");
    process.exitCode = await mcpCommand(cwd, mcpArgs);
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      skills: { type: "boolean" },
      tasks: { type: "boolean" },
      memory: { type: "string" },
      expires: { type: "string" },
      models: { type: "boolean" },
      refresh: { type: "boolean" },
      provider: { type: "string" },
      model: { type: "string" },
      judge: { type: "string" },
      service: { type: "string" },
      bot: { type: "string" },
      activity: { type: "boolean" },
      status: { type: "boolean" },
      stop: { type: "boolean" },
      init: { type: "boolean" },
      "check-bot": { type: "boolean" },
      serve: { type: "boolean" },
      chat: { type: "boolean" },
      browser: { type: "boolean" },
      link: { type: "boolean" },
      links: { type: "boolean" },
      unlink: { type: "string" },
      replies: { type: "boolean" },
      interactive: { type: "boolean" },
      events: { type: "boolean" },
      discord: { type: "boolean" },
      telegram: { type: "boolean" },
      slack: { type: "boolean" },
      demo: { type: "boolean", default: false },
      "data-dir": { type: "string" },
      id: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(usage);
  const message = positionals.join(" ").trim();
  const base = resolve(values["data-dir"] ?? join(homedir(), ".personal-agent"));
  const modes = [values.interactive, values.slack, values.telegram, values.discord, values.events, values.serve, values.chat, values.replies].filter(Boolean);
  const browserFlags = [values.browser, values.link, values.links, values.unlink !== undefined].filter(Boolean);
  if (browserFlags.length && (!values.chat || browserFlags.length !== 1 || values.unlink?.trim() === "" ||
      message || values.id !== undefined)) throw Error(usage);
  if (values["data-dir"]?.trim() === "") throw Error(usage);
  const directory = values.bot === undefined ? base : botDirectory(base, values.bot);
  const controls = [values.activity, values.status, values.stop, values.init, values["check-bot"]].filter(Boolean);
  if (!values.init && (values.model !== undefined || values.judge !== undefined)) throw Error(usage);
  if ((values.provider !== undefined && !values.models) || (values.refresh && !values.provider)) throw Error(usage);
  if (values.skills) {
    if (!values.bot || values.tasks || modes.length || controls.length || message || values.models || values.service !== undefined ||
        values.memory !== undefined || values.expires !== undefined || values.id?.trim() === "") throw Error(usage);
    await openCatalog();
    const profile = watchProfile(directory)();
    const { resources } = await import("./skills.ts");
    const local = resources({
      cwd: profile.workspace, allowed: () => profile.skills !== false,
      canRead: () => profile.workspaceAccess !== "off", command: () => values.id,
    });
    if (values.id) return console.log(await local.load(values.id));
    const { skills, notices } = await local.scan();
    return console.log(JSON.stringify({ skills: skills.map(({ name, description, filePath, disableModelInvocation }) =>
      ({ name, description, filePath, manual: disableModelInvocation })), notices }, null, 2));
  }
  if (values.tasks) {
    if (!values.bot || modes.length || controls.length || message || values.models || values.service !== undefined ||
        values.memory !== undefined || values.expires !== undefined || values.id?.trim() === "") throw Error(usage);
    const { mailbox } = await import("./conversation.ts");
    const { inspectTasks } = await import("./tasks.ts");
    return console.log(JSON.stringify(inspectTasks(mailbox(directory, values.demo), values.id), null, 2));
  }
  if (values.memory !== undefined) {
    if (!values.bot || values.models || values.service !== undefined || modes.length || controls.length ||
        (values.memory !== "save" && (message || values.expires !== undefined))) throw Error(usage);
    await openCatalog();
    watchProfile(directory);
    const { memory } = await import("./memory.ts");
    const store = memory(directory, values.demo, () => "local-cli");
    const id = values.id;
    if (values.memory === "save" && id) return console.log(JSON.stringify(store.save(id, message, values.expires)));
    if (values.memory === "get" && id) return console.log(JSON.stringify(store.get(id)));
    if (values.memory === "forget" && id) return console.log(JSON.stringify(store.forget(id)));
    if (["list", "rebuild"].includes(values.memory) && id === undefined) return console.log(JSON.stringify(store.rebuild()));
    throw Error(usage);
  }
  if (values.expires !== undefined) throw Error(usage);
  if (values.service !== undefined) {
    if (!values.bot || values.models || modes.length || controls.length || message || values.id !== undefined) throw Error(usage);
    const { service } = await import("./service.ts");
    if (values.service === "install") {
      await openCatalog();
      watchProfile(directory, !values.demo);
    }
    return console.log(service(base, values.bot, values.demo, values.service));
  }
  if (values.models) {
    if (controls.length || modes.length || message || values.id || values.bot) throw Error(usage);
    await openCatalog();
    if (values.refresh && values.provider) await refreshProvider(values.provider);
    const rows = modelList(values.provider);
    if (!rows.length) throw Error("此提供方没有已知模型");
    return console.log(rows.join("\n"));
  }
  if (controls.length) {
    if ((!values.bot && !values.activity) || modes.length || message || values.id !== undefined || controls.length > 1) throw Error(usage);
    if (values.activity) {
      const { recentActivity } = await import("./slack-activity.ts");
      return console.log(JSON.stringify(recentActivity(directory), null, 2));
    }
    if (values.status || values.stop) return console.log(JSON.stringify(inspectBot(directory, values.stop)));
    await openCatalog();
    if (values.init && values.bot) initBot(directory, values.bot, values.model, values.judge);
    const profile = watchProfile(directory)();
    return console.log(profile.name, directory, "配置有效", profile.model, "judge", profile.judge);
  }
  if (values.chat || values.replies || values.serve) {
    if (!values.bot || modes.length !== 1 || (!values.chat && (message || values.id !== undefined)) ||
        (values.id !== undefined && (!message || !values.id.trim()))) throw Error(usage);
    if (browserFlags.length) {
      const { browserCommand } = await import("./browser-chat.ts");
      return browserCommand(directory,values.demo,values);
    }
    const { chat, replies, serve } = await import("./local.ts");
    if (values.chat) return chat(directory, values.demo, message, values.id?.trim());
    if (values.replies) return console.log(JSON.stringify(replies(directory, values.demo), null, 2));
    await openCatalog();
    const profile = watchProfile(directory, !values.demo);
    return managed(directory, values.demo ? "serve-demo" : "serve", (signal, report) =>
      supervise((abort, ready) => serve(directory, values.demo, profile, abort, ready), signal, report));
  }
  if ((values.discord || values.telegram) && (!values.bot || values.demo)) throw Error(usage);
  const online = !values.demo && !values.events;
  if (online || values.bot) await openCatalog();
  const profile = values.bot ? watchProfile(directory, online) : undefined;
  if (modes.length) {
    if (message || values.id !== undefined || values["data-dir"]?.trim() === "" ||
        modes.length > 1 || (values.slack && values.demo)) throw Error(usage);
    const mode = values.events ? "events" : values.discord ? "discord" : values.telegram ? "telegram" : values.slack ? "slack" : "terminal";
    const run = async (signal?: AbortSignal, ready?: () => void) => {
      if (values.events) return (await import("./events.ts")).events(directory, profile, signal, ready);
      if (values.discord) return (await import("./discord.ts")).discord(directory, profile!, signal, ready);
      if (values.telegram) return (await import("./telegram.ts")).telegram(directory, profile!, signal, ready);
      if (values.slack) return (await import("./slack.ts")).slack(directory, profile, signal, ready);
      return terminal(directory, values.demo, profile, signal, ready);
    };
    return profile ? managed(directory, mode, (signal, report) => supervise(run, signal, report)) : run();
  }
  if (!message || values.id?.trim() === "" || values["data-dir"]?.trim() === "") {
    throw new Error(usage);
  }
  if (profile) {
    const { single } = await import("./local.ts");
    return managed(directory, "single", async () => {
      console.log(await single(directory, values.demo, profile, values.id?.trim() ?? randomUUID(), message));
    });
  }
  console.log(await ask({
    directory,
    demo: values.demo,
    message,
    requestId: values.id?.trim() ?? randomUUID(),
  }));
}

main().finally(closeCatalog).catch(error => {
  console.error(error instanceof Error ? error.message : "运行失败");
  process.exitCode = 1;
});
