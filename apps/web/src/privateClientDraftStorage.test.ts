import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createPrivateDraftStorage } from "./privateClientDraftStorage";

const key = (id: string) =>
  scopedThreadKey(scopeThreadRef(EnvironmentId.make(id), ThreadId.make("thread")));
const document = (id: string, prompt: string) =>
  JSON.stringify({
    version: 9,
    state: {
      draftsByThreadKey: { [key(id)]: { prompt } },
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    },
  });

describe("private server drafts", () => {
  it("recovers drafts in a fresh client and sends each server only its own drafts", async () => {
    const documents = new Map<string, { revision: number; content: string | null }>([
      ["private-a", { revision: 0, content: document("private-a", "secret-a") }],
      ["private-b", { revision: 0, content: document("private-b", "secret-b") }],
    ]);
    const transport = {
      environments: async () => ["private-a", "private-b"],
      read: async (id: string) => documents.get(id)!,
      save: async (id: string, input: { revision: number; content: string }) => {
        if (input.revision !== documents.get(id)!.revision) throw new Error("conflict");
        const next = { revision: input.revision + 1, content: input.content };
        documents.set(id, next);
        return next;
      },
    };
    const first = createPrivateDraftStorage(transport);
    const merged = (await first.read())!;
    expect(merged).toContain("secret-a");
    expect(merged).toContain("secret-b");
    await first.save(merged.replace("secret-a", "updated-a"));
    expect(documents.get("private-a")!.content).not.toContain("secret-b");
    expect(documents.get("private-b")!.content).not.toContain("updated-a");
    const fresh = createPrivateDraftStorage(transport);
    expect(await fresh.read()).toContain("updated-a");
    await first.save(merged);
    await expect(fresh.save(merged)).rejects.toThrow("conflict");
  });

  it("does not write before hydration or overwrite an unread server", async () => {
    let ids = ["a"];
    const writes: string[] = [];
    const storage = createPrivateDraftStorage({
      environments: async () => ids,
      read: async () => ({ revision: 4, content: null }),
      save: async (id, input) => {
        writes.push(id);
        return { revision: input.revision + 1, content: input.content };
      },
    });
    await expect(storage.save(document("a", "draft"))).rejects.toThrow("Load");
    await storage.read();
    ids = ["a", "b"];
    await expect(storage.save(document("a", "draft"))).rejects.toThrow("new server");
    expect(writes).not.toContain("b");
    ids = [];
    await expect(storage.save(document("a", "draft"))).rejects.toThrow("Connect");
  });

  it("keeps working beside a server without drafts and never writes to it", async () => {
    const writes: string[] = [];
    const storage = createPrivateDraftStorage({
      environments: async () => ["current", "older", "other-format"],
      read: async (id) => {
        if (id === "older") throw new Error("unknown method");
        if (id === "other-format")
          return {
            revision: 2,
            content: document("other-format", "x").replace('"version":9', '"version":8'),
          };
        return { revision: 0, content: document("current", "kept") };
      },
      save: async (id, input) => {
        writes.push(id);
        return { revision: input.revision + 1, content: input.content };
      },
    });
    expect(await storage.read()).toContain("kept");
    expect(storage.unavailableCount()).toBe(2);
    await storage.save(document("current", "edited"));
    expect(writes).toEqual(["current"]);
  });

  it("does not treat corrupt remote drafts as an empty document", async () => {
    const storage = createPrivateDraftStorage({
      environments: async () => ["a"],
      read: async () => ({ revision: 1, content: "broken" }),
      save: async () => {
        throw new Error("must not save");
      },
    });
    await expect(storage.read()).rejects.toThrow();
    await expect(storage.save(document("a", "draft"))).rejects.toThrow("Load");
  });
});
