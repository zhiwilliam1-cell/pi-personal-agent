import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { defaultModel, resolveModel } from "./catalog.ts";

export function selectModel(demo: boolean, gateway = false, configuredModel?: string) {
  const models = createModels();
  if (demo) {
    const local = fauxProvider();
    const respond: FauxResponseFactory = ({ messages }) => {
      local.appendResponses([respond]);
      if (gateway && messages.at(-1)?.role === "toolResult") {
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
