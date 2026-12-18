import { expect, it } from "vite-plus/test";
import { postSlackReply } from "../../../vite/deskSlackReply";

it("sends a native quoted reply to the root and shares a file with the same formatting in one reply", async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const request: typeof fetch = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    return Response.json({
      ok: true,
      file_id: "F1",
      upload_url: "https://files.slack.com/upload/v1/test",
    });
  };
  const doc = {
    type: "doc",
    content: [
      {
        type: "blockquote",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "Note", marks: [{ type: "bold" }] },
              { type: "slackMention", attrs: { id: "U1" } },
            ],
          },
        ],
      },
    ],
  };
  const key = { channel: "C1", threadTs: "100.0" };
  await postSlackReply(request, "test", key, doc, null);
  expect(requests[0]?.url).toBe("https://slack.com/api/chat.postMessage");
  const reply = JSON.parse(String(requests[0]?.init.body));
  expect(reply).toMatchObject({
    channel: "C1",
    thread_ts: "100.0",
    blocks: [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_quote",
            elements: [
              { type: "text", text: "Note", style: { bold: true } },
              { type: "user", user_id: "U1" },
            ],
          },
        ],
      },
    ],
  });
  const file = new File(["data"], "note.txt");
  await postSlackReply(request, "test", key, doc, file);
  expect(requests.map((r) => r.url)).toEqual([
    "https://slack.com/api/chat.postMessage",
    "https://slack.com/api/files.getUploadURLExternal",
    "https://files.slack.com/upload/v1/test",
    "https://slack.com/api/files.completeUploadExternal",
  ]);
  expect(requests[2]?.init.headers).toBeUndefined();
  expect(requests[2]?.init.body).toBe(file);
  const fields = new URLSearchParams(String(requests[3]?.init.body));
  expect(fields.get("channel_id")).toBe("C1");
  expect(fields.get("thread_ts")).toBe("100.0");
  expect(fields.get("blocks")).toBe(JSON.stringify(reply.blocks));
});
