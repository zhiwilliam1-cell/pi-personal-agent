import type { ProfileSource } from "./profile.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { runChannel } from "./runtime.ts";

export function terminal(directory: string, demo: boolean, profile?: ProfileSource, signal?: AbortSignal, ready?: () => void) {
  return runChannel({
    deliver: async (_, kind, value) => console.log(kind === "send" ? value : `:${value}:`),
    async listen(inbox) {
      if (signal?.aborted) return;
      const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, signal });
      try {
        for await (const line of lines) {
          if (signal?.aborted) break;
          if (!line.trim()) continue;
          if (line.trim() === "/exit") break;
          const id = randomUUID();
          inbox.receive({ id, channel: "local", thread: "", ts: id, text: line, reason: "direct" });
          await inbox.drain();
        }
      } finally {
        lines.close();
      }
    },
  }, { profile, ready, directory: join(directory, demo ? "terminal-demo" : "terminal"), demo });
}
