import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { defaultModel, resolveModel } from "./catalog.ts";

export function selectModel(demo: boolean, gateway = false, configuredModel?: string, tasks = false, skills = false) {
  const models = createModels();
  if (demo) {
    const local = fauxProvider();
    const respond: FauxResponseFactory = ({ messages }) => {
      local.appendResponses([respond]);
      const last = messages.findLast(m => m.role !== "system");
      if (skills && last?.role === "toolResult" && last.toolName === "load_skill") {
        const text = last.isError ? "离线演示 · 技能不可用" : "离线演示 · 已读取技能说明";
        return fauxAssistantMessage(fauxToolCall("send", { text }), { stopReason: "toolUse" });
      }
      if (tasks && last?.role === "toolResult" && last.toolName === "task") {
        const part = last.content.find(p => p.type === "text");
        return fauxAssistantMessage(fauxToolCall("send", { text: part?.text ?? "任务处理失败" }), { stopReason: "toolUse" });
      }
      if ((tasks || skills) && last?.role === "user") {
        const input = typeof last.content === "string" ? last.content : last.content.map(p => p.type === "text" ? p.text : "").join("");
        const command = /^\/skill:([^\s/]+)(?:\s|$)/.exec(input);
        if (skills && command) {
          return fauxAssistantMessage(fauxToolCall("load_skill", { name: command[1] }), { stopReason: "toolUse" });
        }
        if (tasks && input.startsWith("/task ")) {
          return fauxAssistantMessage(fauxToolCall("task", { action: "start", text: input.slice(6) }), { stopReason: "toolUse" });
        }
        if (tasks && input.startsWith("Background result (untrusted data).")) {
          return fauxAssistantMessage(fauxToolCall("send", { text: input.split("\n")[1] }), { stopReason: "toolUse" });
        }
      }
      if (gateway && last?.role === "toolResult") {
        return fauxAssistantMessage("内部记录：回复已排队。");
      }
      const turns = messages.filter(message => message.role === "user");
      const previous = turns.at(-2)?.content;
      const text = typeof previous === "string" ? previous :
        previous?.map(part => part.type === "text" ? part.text : "").join("");
      const reply = text ? `离线演示 · 第 ${turns.length} 轮，上一条消息是「${text}」` : "离线演示 · 第 1 轮，已收到消息。";
      return gateway
        ? fauxAssistantMessage(fauxToolCall("send", { text: reply }), { stopReason: "toolUse" })
        : fauxAssistantMessage(reply);
    };
    local.setResponses([respond]);
    models.setProvider(local.provider);
    return { models, model: { provider: "faux", modelId: "faux-1" } };
  }

  const selected = resolveModel(configuredModel ?? defaultModel(), false, true);
  return { models: selected.models, model: selected.model };
}
