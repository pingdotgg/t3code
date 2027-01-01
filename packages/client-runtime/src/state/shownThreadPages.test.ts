import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { createShownThreadPages } from "./shownThreadPages.ts";

const ref = (threadId: string) => ({
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make(threadId),
});

describe("createShownThreadPages", () => {
  it("saves only the rows left on screen, the last shown first and once each", async () => {
    vi.useFakeTimers();
    try {
      const asked: string[] = [];
      const finish: Array<() => void> = [];
      const pages = createShownThreadPages(({ threadId }) => {
        asked.push(threadId);
        return new Promise<void>((resolve) => finish.push(resolve));
      });
      const scrolledPast = pages.show(ref("scrolled-past"));
      pages.show(ref("a"));
      scrolledPast();
      pages.show(ref("b"));
      expect(asked).toEqual([]);

      await vi.runAllTimersAsync();
      expect(asked).toEqual(["b"]);

      finish[0]?.();
      await vi.runAllTimersAsync();
      expect(asked).toEqual(["b", "a"]);

      finish[1]?.();
      pages.show(ref("a"));
      await vi.runAllTimersAsync();
      expect(asked).toEqual(["b", "a"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
