import type { Identity } from "./slack-message.ts";
import type { ProfileSource } from "./profile.ts";
import type { Channel } from "./channel.ts";
import { gateway } from "./gateway.ts";
import { defaultModel, resolveModel } from "./catalog.ts";
import { createJudge } from "./bot.ts";

export async function runChannel(channel: Channel, options: {
  remote?: import("./conversation.ts").Remote; slack?: Identity; events?: boolean; directory: string; pollMs?: number; demo: boolean; profile?: ProfileSource; ready?: () => void; responsibilities?: string;
}) {
  if (!options.demo) resolveModel(options.profile?.().model ?? defaultModel(), false, true);
  const judge = options.profile ? undefined : createJudge(options.demo, options.responsibilities);
  const app = gateway({ ...options, ask: channel.ask, fetchFile: channel.fetchFile, uploadFile: channel.uploadFile, localOnly: !!options.profile && !options.remote && !options.slack && !options.events, judge, deliver: (...args) => channel.deliver(...args) });
  let timer: NodeJS.Timeout | undefined;
  try {
    await app.startPages?.();
    await channel.start?.(app);
    options.ready?.();
    timer = setInterval(() => {
      app.drain().catch(() => console.error("消息队列检查失败，请检查本地存储。"));
    }, options.pollMs ?? 1000);
    await app.drain();
    await channel.listen(app);
  } finally {
    clearInterval(timer);
    try { await channel.stop?.(); } finally { await app.close(); }
  }
}
