import { describe, expect, it } from "vite-plus/test";

import { resolveThreadStatusPresentation } from "./SidebarThreadRow";

// The group heading shows a collapsed group's most urgent member status with this presentation.
// Its color has to match the thread row's, so Waiting must not borrow the Working color.
const gt = ((strings: TemplateStringsArray | { context: string }) =>
  Array.isArray(strings) ? strings[0] : (s: TemplateStringsArray) => s[0]) as never;

describe("resolveThreadStatusPresentation", () => {
  it("keeps Waiting grey and distinct from Working", () => {
    const base = { goal: false, woke: false, unread: false };
    const waiting = resolveThreadStatusPresentation(gt, { ...base, status: "waiting" });
    const working = resolveThreadStatusPresentation(gt, { ...base, status: "working" });
    expect(waiting?.icon).toBe("waiting");
    expect(waiting?.className).toBe("text-muted-foreground");
    expect(waiting?.className).not.toBe(working?.className);
  });
});
