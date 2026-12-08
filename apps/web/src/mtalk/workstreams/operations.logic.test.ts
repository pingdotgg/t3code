import { expect, it } from "vite-plus/test";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { readWorkstreamTag } from "@t3tools/client-runtime/mtalk/workstreams";
import { moveWorkstreamThreads } from "./operations.logic";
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
