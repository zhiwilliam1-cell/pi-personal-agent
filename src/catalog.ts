import type { Models, Provider } from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

let runtime: ModelRuntime | undefined;
let builtins: Models | undefined;

export function catalog(): Models {
  return runtime ?? (builtins ??= builtinModels());
}

export async function openCatalog() {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  runtime = await ModelRuntime.create({ allowModelNetwork: false });
  // This provider ships inside the pinned Pi package, outside its public exports.
  const file = new URL("./extensions/llama/provider.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const llama: { createLlamaProvider(): { provider: Provider } } = await import(file.href);
  runtime.registerNativeProvider(llama.createLlamaProvider().provider);
  await runtime.refresh({ providers: ["llama.cpp"], allowNetwork: false });
}

export async function refreshProvider(provider: string) {
  if (!runtime?.getProvider(provider)) throw Error("提供方不存在");
  const result = await runtime.refresh({
    providers: [provider], allowNetwork: true, force: true, signal: AbortSignal.timeout(15000),
  });
  if (result.aborted || result.errors.size) throw Error("目录刷新失败，请检查模型服务和凭据");
}

export async function closeCatalog() {
  await runtime?.dispose();
  runtime = undefined;
}

export function defaultModel() {
  return process.env.PI_MODEL?.trim() || process.env.OPENAI_MODEL?.trim() || "gpt-5.4-mini";
}

export function modelRef(value: string) {
  if (typeof value !== "string" || !value.trim() || value !== value.trim()) throw Error("模型名称无效");
  const slash = value.indexOf("/");
  const provider = slash < 0 ? "openai" : value.slice(0, slash);
  const modelId = value.slice(slash + 1);
  if (!provider || !modelId) throw Error("模型格式应为 provider/modelId");
  return { provider, modelId };
}

export function resolveModel(value: string, classifier = false, checkAuth = false) {
  const { provider, modelId } = modelRef(value);
  const models = catalog();
  const chat = models.getModel(provider, modelId);
  const decision = classifier ? models.getModelOfType("classifier", provider, modelId) : undefined;
  if (!chat && !decision) throw Error("模型不在 Pi 目录中，请用 --models 查询");
  if (checkAuth && runtime && !runtime.getProviderAuthStatus(provider).configured) {
    const hint = provider === "openai" ? "OPENAI_API_KEY 或 Pi 登录" : provider + " 的 Pi 登录或环境变量";
    throw Error("请配置 " + hint + "，或使用 --demo 离线体验");
  }
  return { models, model: { provider, modelId }, chat, decision };
}

export function validateModels(main: string, judge: string, online = false) {
  resolveModel(main, false, online);
  if (judge !== "main" && judge !== "off") resolveModel(judge, true, online);
}

export function modelList(provider?: string) {
  const models = catalog();
  return [
    ...models.getModels(provider).map(m => [m.provider + "/" + m.id, "chat", m.contextWindow].join("\t")),
    ...models.getModelsOfType("classifier", provider).map(m => [m.provider + "/" + m.id, "classifier"].join("\t")),
  ].sort();
}

export async function providerToken(provider: string) {
  return (await runtime?.getAuth(provider))?.auth.apiKey;
}
