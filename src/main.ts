import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { terminal } from "./terminal.ts";
import { ask } from "./agent.ts";

const usage = '用法：npm start -- [--demo] [--interactive | --slack] [--data-dir 目录] [--id 请求编号] "消息"';

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      interactive: { type: "boolean" },
      slack: { type: "boolean" },
      demo: { type: "boolean", default: false },
      "data-dir": { type: "string" },
      id: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(usage);
  const message = positionals.join(" ").trim();
  const directory = resolve(values["data-dir"] ?? join(homedir(), ".personal-agent"));
  if (values.interactive || values.slack) {
    if (message || values.id !== undefined || values["data-dir"]?.trim() === "" ||
        (values.slack && (values.interactive || values.demo))) throw Error(usage);
    if (values.slack) return (await import("./slack.ts")).slack(directory);
    return terminal(directory, values.demo);
  }
  if (!message || values.id?.trim() === "" || values["data-dir"]?.trim() === "") {
    throw new Error(usage);
  }
  console.log(await ask({
    directory,
    demo: values.demo,
    message,
    requestId: values.id?.trim() ?? randomUUID(),
  }));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "运行失败");
  process.exitCode = 1;
});
