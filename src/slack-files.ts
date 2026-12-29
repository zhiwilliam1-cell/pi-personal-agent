import { maxFile, type Attachment, type FetchFile } from "./attachments.ts";

export type SlackFile = {
  id?: string; name?: string; mimetype?: string; size?: number;
};
export function slackFiles(files?: SlackFile[]): Attachment[] {
  return (files ?? []).slice(0, 20).flatMap(file => {
    if (!file.id || !/^[A-Z0-9]{1,64}$/.test(file.id)) return [];
    return [{
      id: file.id, name: file.name?.slice(0, 240) || file.id,
      mime: file.mimetype?.split(";")[0].trim().toLowerCase().slice(0, 120) || "application/octet-stream",
      size: Number.isSafeInteger(file.size) && file.size! >= 0 ? file.size : undefined,
    }];
  });
}

// Keep private URLs out of the inbox and model transcript. Obtain a fresh URL on cache miss.
export function slackDownload(token: string, request = fetch): FetchFile {
  return async (file, signal) => {
    const init = { signal, redirect: "error" as const, headers: { Authorization: "Bearer " + token } };
    const info = await request("https://slack.com/api/files.info?file=" + encodeURIComponent(file.id), init);
    if (!info.ok) throw Error("无法查询文件");
    const { ok, file: detail } = await info.json();
    if (!ok || detail?.id !== file.id || detail.size > maxFile) throw Error("文件不可用");
    const url = new URL(detail.url_private_download ?? detail.url_private);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/^(?:[a-z0-9-]+\.)*(?:slack\.com|slack-files\.com)$/.test(url.hostname)) throw Error("下载地址无效");
    const response = await request(url, init);
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxFile) {
      await response.body?.cancel();
      throw Error("文件下载失败");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > maxFile) throw Error("文件过大");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  };
}
