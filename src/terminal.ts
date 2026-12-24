import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { gateway } from "./gateway.ts";
import { selectModel } from "./model.ts";

export async function terminal(directory: string, demo: boolean) {
  selectModel(demo);
  const app = gateway({
    directory: join(directory, demo ? "terminal-demo" : "terminal"), demo,
    deliver: async (_, kind, value) => console.log(kind === "send" ? value : `:${value}:`),
  });
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const timer = setInterval(() => void app.drain(), 1000);
  try {
    void app.drain();
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (line.trim() === "/exit") break;
      const id = randomUUID();
      app.receive({ id, channel: "local", thread: "", ts: id, text: line, reason: "direct" });
      await app.drain();
    }
  } finally {
    clearInterval(timer);
    lines.close();
    await app.close();
  }
}
