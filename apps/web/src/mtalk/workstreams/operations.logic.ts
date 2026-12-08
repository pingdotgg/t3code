import type { WorkstreamThread } from "@t3tools/contracts";
import { readWorkstreamTag, workstreamTagChanges } from "@t3tools/client-runtime/mtalk/workstreams";
type Thread = Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">;
export async function moveWorkstreamThreads(
  threads: readonly Thread[],
  name: string | null | undefined,
  automatic: boolean,
  options: {
    enabled: () => boolean;
    tags: (thread: Thread) => readonly string[];
    tag: (thread: Thread, change: { tag: string; enabled: boolean }) => Promise<{ _tag: string }>;
    forget: () => Promise<unknown>;
  },
) {
  name = typeof name === "string" ? name.trim() : name;
  const failed: (typeof threads)[number][] = [];
  for (const t of threads) {
    if (automatic && !options.enabled()) break;
    const tags = options.tags(t);
    if (automatic && readWorkstreamTag(tags) !== undefined) continue;
    let ok = true;
    for (const change of workstreamTagChanges(tags, name, automatic)) {
      const r = await options.tag(t, change);
      if (r._tag !== "Success") {
        ok = false;
        break;
      }
    }
    if (!ok) failed.push(t);
  }
  if (!automatic) await options.forget().catch(() => undefined);
  return failed;
}
