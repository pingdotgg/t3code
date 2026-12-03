import { EnvironmentId, ThreadId, type JarvisToday } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  formatJarvisDay,
  jarvisEntryView,
  jarvisRuntimeIsReadOnly,
  jarvisWaitingCount,
  primaryJarvisEnvironmentId,
} from "./jarvisEntry.logic";

const environmentId = EnvironmentId.make("primary");
const otherEnvironmentId = EnvironmentId.make("secondary");
const threadId = ThreadId.make("today-thread");
const otherThreadId = ThreadId.make("different-thread");
const day = "2026-11-30";
const command = { id: "confirm:hash", label: "Confirm", type: "command" } as const;
const cancel = { id: "cancel:hash", label: "Cancel", type: "command" } as const;

afterEach(() => {
  vi.restoreAllMocks();
});

function today(overrides: Partial<JarvisToday> = {}): JarvisToday {
  return {
    environmentId,
    day,
    today: null,
    previous: [],
    morning: null,
    status: { availability: "ready", detail: null },
    ...overrides,
  };
}

function primaryEntry(environment: EnvironmentId, enabled = true, primary = false) {
  return [
    environment,
    { enabled, target: { _tag: primary ? "PrimaryConnectionTarget" : "BearerConnectionTarget" } },
  ] as const;
}

describe("mobile Jarvis entry views", () => {
  it("hides only while no value or error has arrived", () => {
    expect(jarvisEntryView(null, null)).toEqual({ kind: "hidden" });
  });

  it("shows a failure when the first snapshot is missing and a stream error has arrived", () => {
    expect(jarvisEntryView(null, "offline")).toEqual({ kind: "failed" });
  });

  it("keeps the last thread visible after a stream error, using today rather than a previous day", () => {
    expect(
      jarvisEntryView(
        today({
          today: threadId,
          previous: [{ day: "2026-11-29", threadId: otherThreadId }],
        }),
        "offline",
      ),
    ).toEqual({ kind: "open", threadId, day });
  });

  it.each([
    ["ready", null],
    ["watcher-down", "The watcher isn't running."],
  ] as const)(
    "offers a start when today is null and availability is %s",
    (availability, detail) => {
      expect(jarvisEntryView(today({ status: { availability, detail } }), null)).toEqual({
        kind: "can-start",
        detail,
      });
    },
  );

  it("hides disabled Jarvis even if a snapshot carries a thread", () => {
    expect(
      jarvisEntryView(
        today({
          today: threadId,
          status: { availability: "disabled", detail: "Turned off." },
        }),
        null,
      ),
    ).toEqual({ kind: "hidden" });
  });

  it.each([
    ["not-installed", "Jarvis is missing from this environment."],
    ["needs-update", "This version is too old."],
  ] as const)("exposes the supplied %s reason", (availability, detail) => {
    expect(jarvisEntryView(today({ status: { availability, detail } }), null)).toEqual({
      kind: "unavailable",
      detail,
    });
  });
});

describe("mobile Jarvis row data", () => {
  it("returns no environment when there are no enabled connections", () => {
    expect(primaryJarvisEnvironmentId(new Map())).toBeNull();
    expect(primaryJarvisEnvironmentId(new Map([primaryEntry(environmentId, false)]))).toBeNull();
  });

  it("uses the explicit primary regardless of connection order", () => {
    expect(
      primaryJarvisEnvironmentId(
        new Map([primaryEntry(otherEnvironmentId), primaryEntry(environmentId, true, true)]),
      ),
    ).toBe(environmentId);
  });

  it("uses the first enabled connection in catalog order when mobile has only saved connections", () => {
    expect(
      primaryJarvisEnvironmentId(
        new Map([
          primaryEntry(EnvironmentId.make("disabled"), false),
          primaryEntry(environmentId),
          primaryEntry(otherEnvironmentId),
        ]),
      ),
    ).toBe(environmentId);
  });

  it("counts zero before any proposal with actions", () => {
    expect(jarvisWaitingCount([])).toBe(0);
    expect(jarvisWaitingCount([{ kind: "jarvis.proposal", actions: [] }])).toBe(0);
  });

  it("counts each Jarvis proposal once, including one action, and ignores other card kinds", () => {
    expect(
      jarvisWaitingCount([
        { kind: "jarvis.proposal", actions: [command, cancel] },
        { kind: "jarvis.proposal", actions: [cancel] },
        { kind: "dispatch.decision", actions: [command] },
        { kind: "jarvis.proposal", actions: [] },
      ]),
    ).toBe(2);
  });

  it("formats the date with the selected locale and UTC", () => {
    const formatter = vi.spyOn(Intl, "DateTimeFormat");
    expect(formatJarvisDay(day, "en-US")).toBe("Mon, Nov 30");
    expect(formatJarvisDay(day, "fr-FR")).toBe("lun. 30 nov.");
    expect(formatter).toHaveBeenCalledWith("en-US", expect.objectContaining({ timeZone: "UTC" }));
  });

  it.each(["", "invalid", "2026-02-29", "2026-11-31", "2026-13-01"])(
    "preserves the raw day when %j is not a calendar date",
    (value) => expect(formatJarvisDay(value, "en-US")).toBe(value),
  );

  it("formats a leap day and the first day of a year", () => {
    expect(formatJarvisDay("2024-02-29", "en-US")).toBe("Thu, Feb 29");
    expect(formatJarvisDay("2026-01-01", "en-US")).toBe("Thu, Jan 1");
  });
});

describe("mobile Jarvis Runtime settings", () => {
  it("makes today's and earlier tagged Jarvis threads read-only", () => {
    expect(jarvisRuntimeIsReadOnly({ tags: ["jarvis", "jarvis:2026-11-30"] }, undefined)).toBe(
      true,
    );
    expect(jarvisRuntimeIsReadOnly({}, { tags: ["jarvis", "jarvis:2026-11-29"] })).toBe(true);
  });

  it("keeps ordinary threads editable with missing or unrelated tags", () => {
    expect(jarvisRuntimeIsReadOnly({}, undefined)).toBe(false);
    expect(jarvisRuntimeIsReadOnly({ tags: ["jarvis:2026-11-30", "jarvis-like"] }, undefined)).toBe(
      false,
    );
    expect(jarvisRuntimeIsReadOnly({ tags: ["jarvis"] }, {})).toBe(false);
  });
});
