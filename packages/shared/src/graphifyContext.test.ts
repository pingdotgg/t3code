import { expect, it } from "vite-plus/test";

import { formatGraphContext } from "./graphifyContext.ts";

it("wraps output in a fenced block and marks truncation", () => {
  expect(formatGraphContext(" a\nb \n", false)).toBe("Graph context:\n```\na\nb\n```\n");
  expect(formatGraphContext("a", true)).toBe("Graph context:\n```\na\n[truncated]\n```\n");
});
