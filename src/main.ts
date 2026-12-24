import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ask } from "./agent.ts";

const usage = '用法：npm start -- [--demo] [--data-dir 目录] [--id 请求编号] "消息"';

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      demo: { type: "boolean", default: false },
      "data-dir": { type: "string" },
      id: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(usage);
  const message = positionals.join(" ").trim();
  if (!message || values.id?.trim() === "" || values["data-dir"]?.trim() === "") {
    throw new Error(usage);
  }
  console.log(await ask({
    directory: resolve(values["data-dir"] ?? join(homedir(), ".personal-agent")),
    demo: values.demo,
    message,
    requestId: values.id?.trim() ?? randomUUID(),
  }));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : "运行失败");
  process.exitCode = 1;
});
