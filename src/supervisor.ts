import { setTimeout as sleep } from "node:timers/promises";

export type Phase =
  | { state: "starting" | "running" }
  | { state: "retrying"; attempt: number; retryAt: string; reason: "network" | "rate_limit" };
export type Report = (phase: Phase) => void;
type Start = (signal: AbortSignal, ready: () => void) => Promise<void>;

function retry(error: unknown) {
  const e = error as { code?: string; statusCode?: number; retryAfter?: number };
  if (e?.code === "channel_rate_limit" || e?.code === "slack_webapi_rate_limited_error") {
    return { reason: "rate_limit" as const, delay: Math.max(60, e.retryAfter || 60) * 1000 };
  }
  if (e?.code === "channel_network" || e?.code === "slack_webapi_request_error" || e?.code === "slack_socket_mode_websocket_error" ||
      (e?.code === "slack_webapi_http_error" && (e.statusCode ?? 0) >= 500)) {
    return { reason: "network" as const, delay: 60000 };
  }
}

export async function supervise(start: Start, signal: AbortSignal, report: Report,
  wait = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal })) {
  for (let attempt = 1; !signal.aborted; attempt++) {
    report({ state: "starting" });
    let ready = false;
    try {
      await start(signal, () => {
        ready = true;
        report({ state: "running" });
      });
      return;
    } catch (error) {
      if (signal.aborted) return;
      // Once connected the channel owns reconnection. Do not restart a running
      // channel on arbitrary application errors or repeat external effects.
      const next = !ready && retry(error);
      if (!next) throw error;
      const retryAt = new Date(Date.now() + next.delay).toISOString();
      report({ state: "retrying", attempt, retryAt, reason: next.reason });
      console.error("助手连接失败，下次尝试", retryAt);
      try {
        await wait(next.delay, signal);
      } catch (cause) {
        if (!signal.aborted) throw cause;
      }
    }
  }
}
