import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  DesktopThreadNotificationDismissSchema,
  DesktopThreadNotificationResultSchema,
  DesktopThreadNotificationSchema,
} from "./ipc.ts";

const decodeNotification = Schema.decodeUnknownSync(DesktopThreadNotificationSchema);
const decodeDismiss = Schema.decodeUnknownSync(DesktopThreadNotificationDismissSchema);
const decodeResult = Schema.decodeUnknownSync(DesktopThreadNotificationResultSchema);

const validNotification = {
  environmentId: "env-1",
  threadId: "thread-1",
  title: "Agent finished",
  body: "Build passed",
  actionLabel: "Open thread",
};

describe("DesktopThreadNotificationSchema", () => {
  it("accepts valid payloads including empty body and trims non-empty fields before length checks", () => {
    expect(
      decodeNotification({
        environmentId: "  env-1  ",
        threadId: "  thread-1  ",
        title: "  Agent finished  ",
        body: "",
        actionLabel: "  Open thread  ",
      }),
    ).toEqual({
      environmentId: "env-1",
      threadId: "thread-1",
      title: "Agent finished",
      body: "",
      actionLabel: "Open thread",
    });

    const maxTitle = "a".repeat(200);
    const maxBody = "b".repeat(350);
    const maxActionLabel = "c".repeat(64);
    expect(
      decodeNotification({
        environmentId: "env-1",
        threadId: "thread-1",
        title: `   ${maxTitle}   `,
        body: maxBody,
        actionLabel: `   ${maxActionLabel}   `,
      }),
    ).toEqual({
      environmentId: "env-1",
      threadId: "thread-1",
      title: maxTitle,
      body: maxBody,
      actionLabel: maxActionLabel,
    });
  });

  it("rejects blank identifiers, title, or actionLabel", () => {
    for (const override of [
      { environmentId: "" },
      { environmentId: "   " },
      { threadId: "" },
      { threadId: "   " },
      { title: "" },
      { title: "   " },
      { actionLabel: "" },
      { actionLabel: "   " },
    ]) {
      expect(() => decodeNotification({ ...validNotification, ...override })).toThrow();
    }
  });

  it("rejects fields exceeding toast XML payload bounds", () => {
    for (const override of [
      { title: "a".repeat(201) },
      { title: `   ${"a".repeat(201)}   ` },
      { body: "b".repeat(351) },
      { actionLabel: "c".repeat(65) },
      { actionLabel: `   ${"c".repeat(65)}   ` },
    ]) {
      expect(() => decodeNotification({ ...validNotification, ...override })).toThrow();
    }
  });
});

describe("DesktopThreadNotificationDismissSchema", () => {
  it("accepts undefined, empty object, focus, and dismiss reasons", () => {
    expect(decodeDismiss(undefined)).toBeUndefined();
    expect(decodeDismiss({})).toEqual({});
    expect(decodeDismiss({ reason: "focus" })).toEqual({ reason: "focus" });
    expect(decodeDismiss({ reason: "dismiss" })).toEqual({ reason: "dismiss" });
  });

  it("rejects unknown reasons and null", () => {
    for (const invalid of [{ reason: "close" }, { reason: "" }, { reason: 1 }, null]) {
      expect(() => decodeDismiss(invalid)).toThrow();
    }
  });
});

describe("DesktopThreadNotificationResultSchema", () => {
  it("accepts valid notification results and rejects unknown literals", () => {
    for (const valid of ["shown", "replaced", "suppressed", "unsupported"] as const) {
      expect(decodeResult(valid)).toBe(valid);
    }

    for (const invalid of ["dismissed", "failed", "", null, undefined]) {
      expect(() => decodeResult(invalid)).toThrow();
    }
  });
});
