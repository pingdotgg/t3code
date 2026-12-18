import type { JSONContent } from "@tiptap/core";

type Thread = { channel: string; threadTs: string };
type Inline =
  | { type: "user"; user_id: string }
  | { type: "text"; text: string; style?: Record<string, true> }
  | { type: "link"; url: string; text: string; style?: Record<string, true> };

function inline(nodes: JSONContent[]): Inline[] {
  const parts: Inline[] = [];
  for (const node of nodes) {
    if (node.type === "slackMention") {
      const id = node.attrs?.id;
      if (typeof id !== "string" || !/^[UW][A-Z0-9]+$/.test(id)) throw new Error("Unknown mention");
      parts.push({ type: "user", user_id: id });
    } else if (node.type === "hardBreak") {
      parts.push({ type: "text", text: "\n" });
    } else if (node.type === "text" && typeof node.text === "string") {
      const style: Record<string, true> = {};
      let url: string | undefined;
      for (const mark of node.marks ?? []) {
        if (mark.type === "link") {
          const href = mark.attrs?.href;
          if (typeof href !== "string" || !/^https?:\/\//i.test(href) || !URL.canParse(href))
            throw new Error("Invalid link");
          url = href;
        } else if (["bold", "italic", "strike", "underline", "code"].includes(mark.type))
          style[mark.type] = true;
      }
      const fields = { text: node.text, ...(Object.keys(style).length ? { style } : {}) };
      parts.push(url ? { type: "link", url, ...fields } : { type: "text", ...fields });
    } else {
      const children = inline(node.content ?? []);
      if (parts.length) parts.push({ type: "text", text: "\n" });
      parts.push(...children);
    }
  }
  return parts;
}

function blocksFor(document: JSONContent) {
  if (document.type !== "doc" || !Array.isArray(document.content)) throw new Error("Missing draft");
  const elements = [];
  for (const node of document.content) {
    const children = node.content ?? [];
    if (node.type === "bulletList" || node.type === "orderedList") {
      elements.push({
        type: "rich_text_list",
        style: node.type === "bulletList" ? "bullet" : "ordered",
        elements: children.map((item) => ({
          type: "rich_text_section",
          elements: inline(item.content ?? []),
        })),
      });
      continue;
    }
    const type =
      node.type === "blockquote"
        ? "rich_text_quote"
        : node.type === "codeBlock"
          ? "rich_text_preformatted"
          : "rich_text_section";
    const parts = inline(children);
    if (parts.length) elements.push({ type, elements: parts });
    else if (elements.length)
      elements.push({ type: "rich_text_section", elements: [{ type: "text", text: "\n" }] });
  }
  return elements.length ? [{ type: "rich_text", elements }] : [];
}

export async function postSlackReply(
  request: typeof fetch,
  token: string,
  key: Thread,
  document: JSONContent,
  file: File | null,
) {
  const blocks = blocksFor(document);
  const api = async (method: string, body: URLSearchParams | string) => {
    const response = await request("https://slack.com/api/" + method, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: "Bearer " + token,
        ...(typeof body === "string" ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      },
      body,
    });
    if (!response.ok) throw new Error("Slack request failed");
    const result = (await response.json()) as {
      ok: boolean;
      file_id?: string;
      upload_url?: string;
    };
    if (!result.ok) throw new Error("Slack refused the reply");
    return result;
  };
  if (!file) {
    if (!blocks.length) throw new Error("Empty reply");
    await api(
      "chat.postMessage",
      JSON.stringify({
        channel: key.channel,
        thread_ts: key.threadTs,
        blocks,
        unfurl_links: false,
        unfurl_media: false,
      }),
    );
    return;
  }
  const ticket = await api(
    "files.getUploadURLExternal",
    new URLSearchParams({ filename: file.name, length: String(file.size) }),
  );
  if (
    !ticket.file_id ||
    !ticket.upload_url ||
    new URL(ticket.upload_url).origin !== "https://files.slack.com"
  )
    throw new Error("Invalid upload ticket");
  const upload = await request(ticket.upload_url, {
    method: "POST",
    body: file,
    redirect: "error",
    signal: AbortSignal.timeout(120000),
  });
  if (!upload.ok) throw new Error("File upload failed");
  // Slack publishes the file and blocks together. A separate chat.postMessage would duplicate the reply.
  await api(
    "files.completeUploadExternal",
    new URLSearchParams({
      files: JSON.stringify([{ id: ticket.file_id, title: file.name }]),
      channel_id: key.channel,
      thread_ts: key.threadTs,
      ...(blocks.length ? { blocks: JSON.stringify(blocks) } : {}),
    }),
  );
}
