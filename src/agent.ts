import { fileTools } from "./workspace.ts";
import type { Profile } from "./profile.ts";
import { mkdir } from "node:fs/promises";
import { privateMemory } from "./memory.ts";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ConversationIdle, AssistantEntry, defineExtension, section, createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { compactionSettings } from "./compaction.ts";
import { messaging, type Actions } from "./tools.ts";
import { selectModel } from "./model.ts";

type Options = { directory: string; demo: boolean; profile?: Profile };

export async function openAgent(input: Options, actions?: Actions) {
  const { models, model } = selectModel(input.demo, !!actions, input.profile?.model);
  const window = models.getModel(model.provider, model.modelId)?.contextWindow;
  const compaction = compactionSettings(process.env, window);
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  const file = join(input.directory, input.demo ? "demo.sqlite" : "agent.sqlite");
  const storage = await openNodeSqliteStorage(file, { prefix: "pi_" });
  const registry = createRegistry();
  const profile = input.profile;
  let localId: string | undefined;
  const memories = profile && profile.autoMemory !== false
    ? privateMemory(dirname(profile.workspace), input.demo, () => actions ? actions.memorySource?.() : localId)
    : undefined;
  if (profile) registry.install(defineExtension({
    name: "identity",
    tools: [...fileTools(profile.workspace, profile.workspaceAccess, actions?.allowFiles), ...memories?.tools ?? []],
    sections: [...(memories ? [memories.prompt] : []), section("identity", () => [profile.name, profile.persona, profile.responsibilities].join("\n"))],
  }));
  if (actions) registry.install(messaging(actions, () => root));
  const harness = await Harness.open(storage, { models, registry, settings: { compaction } }, context);
  let root: Awaited<ReturnType<typeof harness.root>>;
  try {
    root = await harness.root(context, { agent: { model } });
    await root.configure({ model, thinkingLevel: profile?.thinking }, context);
    harness.resume();
  } catch (error) {
    await harness.close(context);
    throw error;
  }

  async function submit(message: string, requestId: string, steer = false) {
    localId = requestId;
    const submission = await root.submit({
      type: "input", content: message, requestId,
      ...(steer ? { whenBusy: "steer" as const, whenIdle: "reject" as const } : { whenBusy: "followUp" as const }),
    }, context);
    const result = await submission.wait(context);
    // An explicit context_reset ends the current input without an assistant entry.
    if (actions && result.type === "input" && result.status === "unanswered" && result.reason === "reset") return;
    if (result.type !== "input" || result.status !== "done") {
      throw new Error(`本轮未完成（${result.status}）。请检查模型配置和网络。`);
    }
    if (actions && !actions.localAnswer?.()) return; // External channels require explicit delivery.
    // A retried request may refer to an older turn, not the last transcript entry.
    const answer = await root.commit(tx => tx.entry(AssistantEntry, result.answer), context);
    const response = answer?.model?.[0];
    if (response?.role !== "assistant") throw new Error("找不到本轮回复。");
    const reply = response.content
      .filter(part => part.type === "text").map(part => part.text).join("\n");
    if (!reply) throw new Error("模型未返回文本。");
    return reply;
  }

  return { submit, close: () => harness.close(context) };
}

export async function ask(input: Options & { message: string; requestId: string }) {
  const agent = await openAgent(input);
  try {
    return await agent.submit(input.message, input.requestId);
  } finally {
    await agent.close();
  }
}

export async function trySteer(agent: Awaited<ReturnType<typeof openAgent>>, text: string, id: string) {
  try {
    await agent.submit(text, id, true);
    return true;
  } catch (error) {
    if (error instanceof ConversationIdle) return false;
    throw error;
  }
}
