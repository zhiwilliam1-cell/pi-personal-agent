import type { Channel } from "./channel.ts";
import { gateway } from "./gateway.ts";
import { createJudge } from "./bot.ts";

export async function runChannel(channel: Channel, options: {
  directory: string; demo: boolean; responsibilities?: string;
}) {
  const judge = createJudge(options.demo, options.responsibilities);
  const app = gateway({ ...options, judge, deliver: (...args) => channel.deliver(...args) });
  let timer: NodeJS.Timeout | undefined;
  try {
    await channel.start?.(app);
    timer = setInterval(() => {
      app.drain().catch(() => console.error("消息队列检查失败，请检查本地存储。"));
    }, 1000);
    await app.drain();
    await channel.listen(app);
  } finally {
    clearInterval(timer);
    try { await channel.stop?.(); } finally { await app.close(); }
  }
}
