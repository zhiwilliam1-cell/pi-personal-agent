import type { Attachment, FetchFile } from "./attachments.ts";

export interface Event {
  files?: Attachment[];
  id: string;
  channel: string;
  thread: string;
  ts: string;
  text: string;
  reason: "direct" | "page" | "mention" | "ambient" | "patrol" | "activity" | "command" | "task";
  activity?: { source: string; label: string; actionId: string; message: string; kind: "command" | "interaction" };
}

export type Upload = { name: string; bytes: Uint8Array };
export type UploadFile = (event: Event, file: Upload) => Promise<void>;
export type Deliver = (event: Event, kind: "send" | "react", value: string) => Promise<void>;

export interface Inbox {
  choose?: import("./choices.ts").Choose;
  receive(event: Event): void;
  withdraw(id: string): void;
  drain(): Promise<void>;
}

export interface Channel {
  ask?: import("./choices.ts").Ask;
  fetchFile?: FetchFile;
  uploadFile?: UploadFile;
  deliver: Deliver;
  // Start returns when outbound delivery is available. Listen ends on EOF or shutdown.
  start?(inbox: Inbox): Promise<void>;
  listen(inbox: Inbox): Promise<void>;
  stop?(): Promise<void>;
}
