import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { BotDeliverable, isSafeDeliverableFilePath } from "./botDeliverable.ts";

const decodeDeliverable = Schema.decodeUnknownSync(BotDeliverable);
const encodeDeliverable = Schema.encodeSync(BotDeliverable);

const valid = {
  id: "del-1",
  logicalKey: "triage-report",
  projectId: "project-1",
  title: "Triage report",
  version: 1,
  provenance: { botId: "planner", threadId: "thread-1" },
  items: [{ id: "item-1", kind: "report", label: "Summary", reference: "reports/triage.md" }],
  visibility: "project",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("BotDeliverable", () => {
  it("round-trips through decode and encode", () => {
    const deliverable = decodeDeliverable(valid);
    expect(deliverable.version).toBe(1);
    expect(deliverable.visibility).toBe("project");
    expect(encodeDeliverable(deliverable)).toEqual(valid);
  });

  it("requires at least one item and version >= 1", () => {
    expect(() => decodeDeliverable({ ...valid, items: [] })).toThrow();
    expect(() => decodeDeliverable({ ...valid, version: 0 })).toThrow();
  });
});

describe("isSafeDeliverableFilePath", () => {
  it("accepts ordinary project-relative paths", () => {
    expect(isSafeDeliverableFilePath("reports/triage.md")).toBe(true);
    expect(isSafeDeliverableFilePath("a/b/c.txt")).toBe(true);
  });

  it("rejects traversal, absolute roots, drive prefixes, empty and null bytes", () => {
    expect(isSafeDeliverableFilePath("../secret")).toBe(false);
    expect(isSafeDeliverableFilePath("a/../../secret")).toBe(false);
    expect(isSafeDeliverableFilePath("/etc/passwd")).toBe(false);
    expect(isSafeDeliverableFilePath("C:\\win")).toBe(false);
    expect(isSafeDeliverableFilePath("")).toBe(false);
    expect(isSafeDeliverableFilePath("a\0b")).toBe(false);
  });
});
