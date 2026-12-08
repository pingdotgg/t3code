import { expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { readWorkstreamTag } from "@t3tools/client-runtime/mtalk/workstreams";
import { moveWorkstreamThreads, renameWorkstreamThreads, renameMerge } from "./operations.logic";
it("writes owner tags before forgetting and keeps a successful move when forgetting fails, including letting rules place it", async () => {
  for (const name of ["  Moved  ", undefined]) {
    const thread = {
      environmentId: EnvironmentId.make("machine"),
      threadId: ThreadId.make("t"),
      tags: ["ws:Old", "ws~:Auto"],
    };
    const tags = new Set(thread.tags);
    let forgotten = false;
    const failed = await moveWorkstreamThreads([thread], name, false, {
      enabled: () => true,
      tags: () => [...tags],
      tag: async (_, change) => {
        if (change.enabled) tags.add(change.tag);
        else tags.delete(change.tag);
        return { _tag: "Success" };
      },
      forget: async () => {
        forgotten = true;
        expect(readWorkstreamTag([...tags])).toBe(name?.trim());
        throw new Error("organizer unavailable");
      },
    });
    expect(forgotten).toBe(true);
    expect(failed).toEqual([]);
    expect(readWorkstreamTag([...tags])).toBe(name?.trim());
    expect([...tags].some((t) => t.startsWith("ws~:"))).toBe(false);
  }
});

it("forgets every thread the owner action succeeded on, including ones needing no tag change", async () => {
  for (const name of ["New", undefined]) {
    const threads = ["ok", "failed"].map((id) => ({
      environmentId: EnvironmentId.make("a"),
      threadId: ThreadId.make(id),
      tags: ["ws:Old"] as readonly string[],
    }));
    const forgotten: string[] = [];
    const options = {
      enabled: () => true,
      tags: (t: (typeof threads)[number]) => t.tags,
      tag: async (t: (typeof threads)[number]) => ({
        _tag: t.threadId === "ok" ? "Success" : "Failure",
      }),
      forget: async (done: readonly (typeof threads)[number][]) => {
        forgotten.push(...done.map((t) => t.threadId));
      },
    };
    expect(
      (await moveWorkstreamThreads(threads, name, false, options)).map((t) => t.threadId),
    ).toEqual(["failed"]);
    expect(forgotten).toEqual(["ok"]);
    forgotten.length = 0;
    await moveWorkstreamThreads([threads[1]!], name, false, options);
    expect(forgotten).toEqual([]);
    await moveWorkstreamThreads(
      [{ ...threads[0]!, tags: name ? ["ws:" + name] : [] }],
      name,
      false,
      options,
    );
    expect(forgotten).toEqual(["ok"]);
  }
});
it("finishes rename despite another machine failing, writes tags first, and preserves an organizer error and merge on Retry", async () => {
  const organizer = EnvironmentId.make("organizer"),
    other = EnvironmentId.make("other");
  for (const failing of [other, organizer]) {
    const events: string[] = [];
    const input = { from: "Old", to: "New", merge: true };
    const options = {
      organizer,
      machines: [other, organizer],
      move: async () => {
        events.push("tags");
        return [];
      },
      rename: async (id: EnvironmentId, request: typeof input) => {
        events.push(id);
        expect(request.merge).toBe(true);
        return { _tag: id === failing ? "Failure" : "Success" };
      },
    };
    const result = await renameWorkstreamThreads([], input, options);
    expect(result).toEqual({ missing: [], recordError: failing === organizer });
    expect(events).toEqual(
      failing === organizer ? ["tags", organizer] : ["tags", organizer, other],
    );
    if (result.recordError) {
      const merge = renameMerge("New", true, { name: "New", merge: input.merge }, false);
      expect(merge).toBe(true);
      expect((await renameWorkstreamThreads([], { ...input, merge }, options)).recordError).toBe(
        true,
      );
    }
  }
});
