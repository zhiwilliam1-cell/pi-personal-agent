import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";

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

  if (!process.env.OPENAI_API_KEY?.trim()) {
    throw new Error("请设置 OPENAI_API_KEY，或使用 npm run demo -- \"你好\" 离线体验。");
  }
  const modelId = configuredModel || process.env.OPENAI_MODEL?.trim() || "gpt-5.4-mini";
  models.setProvider(openaiProvider());
  if (!models.getModel("openai", modelId)) throw new Error("OPENAI_MODEL 不在当前 SDK 的模型目录中。");
  return { models, model: { provider: "openai", modelId } };
}
