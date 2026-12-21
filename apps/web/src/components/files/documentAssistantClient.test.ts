import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { askDocument, documentEndpoint } from "./documentAssistantClient";

const request = {
  endpoint: new URL("https://model.example/v1/chat/completions"),
  model: "editor",
  document: "Draft",
  selection: "raft",
  context: "Style guide",
  instruction: "Shorten",
  history: [],
  rewrite: true,
  signal: new AbortController().signal,
};

describe("document assistant", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("allows HTTP only on the client loopback and rejects credentials in the URL", () => {
    expect(documentEndpoint("http://localhost:8080/v1")?.port).toBe("8080");
    expect(documentEndpoint("http://[::1]/")?.hostname).toBe("[::1]");
    expect(documentEndpoint("http://localhost.example")).toBeNull();
    expect(documentEndpoint("https://user:pass@example.com")).toBeNull();
    expect(documentEndpoint("https://example.com/?key=value")).toBeNull();
    expect(documentEndpoint("/api/chat")).toBeNull();
  });

  it("sends only explicit context, without ambient credentials or redirects", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ choices: [{ message: { content: "short" } }] }));
    vi.stubGlobal("fetch", fetch);
    await expect(askDocument(request)).resolves.toBe("short");
    const options = fetch.mock.calls[0]?.[1];
    expect(options).toMatchObject({
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    const payload = JSON.parse(String(options?.body));
    expect(Object.keys(payload).sort()).toEqual(["messages", "model"]);
    expect(payload.messages).toHaveLength(2);
    expect(JSON.parse(payload.messages[1].content)).toEqual({
      document: "Draft",
      selection: "raft",
      context: "Style guide",
      instruction: "Shorten",
    });
  });

  it("rejects oversized responses before decoding an otherwise valid suggestion", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        choices: [{ message: { content: "ok" } }],
        padding: "x".repeat(1024 * 1024),
      }),
    );
    await expect(askDocument(request)).rejects.toMatchObject({ code: "document-too-large" });
  });
});
