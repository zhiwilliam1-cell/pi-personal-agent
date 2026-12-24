import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { selectModel } from "./model.ts";

export async function ask(input: { directory: string; demo: boolean; message: string; requestId: string }) {
  const { models, model } = selectModel(input.demo);
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  const file = join(input.directory, input.demo ? "demo.sqlite" : "agent.sqlite");
  const storage = await openNodeSqliteStorage(file, { prefix: "pi_" });
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, context);
  try {
    const root = await harness.root(context, { agent: { model } });
    await root.configure({ model }, context);
    harness.resume();
    const submission = await root.submit({
      type: "input", content: input.message, requestId: input.requestId, whenBusy: "followUp",
    }, context);
    const result = await submission.wait(context);
    if (result.type !== "input" || result.status !== "done") {
      throw new Error(`本轮未完成（${result.status}）。请检查模型配置和网络。`);
    }
    // A retried request may refer to an older turn, not the last transcript entry.
    const answer = await root.commit(tx => tx.entry(AssistantEntry, result.answer), context);
    const message = answer?.model?.[0];
    if (message?.role !== "assistant") throw new Error("找不到本轮回复。");
    const reply = message.content
      .filter(part => part.type === "text").map(part => part.text).join("\n");
    if (!reply) throw new Error("模型未返回文本。");
    return reply;
  } finally {
    await harness.close(context);
  }
}
