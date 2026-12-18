import { describe, expect, it } from "@effect/vitest";

import {
  acknowledgeComposerNativeEvent,
  assumeComposerControlledState,
  isComposerNativeEcho,
  pruneAcknowledgedComposerNativeEvents,
  resolveComposerControlledEventCount,
  resolveComposerNativeResetGeneration,
} from "./composerEditorRevision";

describe("isComposerNativeEcho", () => {
  const snapshots = [{ eventCount: 3, value: "native", selection: { start: 6, end: 6 } }];

  it("matches the exact native text revision and selection", () => {
    expect(isComposerNativeEcho("native", { start: 6, end: 6 }, 3, snapshots)).toBe(true);
  });

  it("does not claim parent-driven selection or repeated-text updates", () => {
    expect(isComposerNativeEcho("native", { start: 2, end: 2 }, 3, snapshots)).toBe(false);
    expect(isComposerNativeEcho("native", { start: 6, end: 6 }, 4, snapshots)).toBe(false);
    expect(isComposerNativeEcho("parent edit", { start: 6, end: 6 }, 3, snapshots)).toBe(false);
  });
});

describe("resolveComposerControlledEventCount", () => {
  const snapshots = [
    { eventCount: 0, value: "", selection: { start: 0, end: 0 } },
    { eventCount: 2, value: "a", selection: { start: 1, end: 1 } },
    { eventCount: 4, value: "ab", selection: { start: 2, end: 2 } },
  ];

  it("tags a delayed parent value with the native revision that produced it", () => {
    expect(resolveComposerControlledEventCount("a", { start: 1, end: 1 }, 4, snapshots)).toBe(2);
  });

  it("allows an unmatched parent-driven edit at the latest native revision", () => {
    expect(resolveComposerControlledEventCount("/plan ", { start: 6, end: 6 }, 4, snapshots)).toBe(
      4,
    );
  });

  it("keeps a stale selection paired with current text behind the native revision", () => {
    expect(resolveComposerControlledEventCount("ab", { start: 1, end: 1 }, 4, snapshots)).toBe(3);
  });
});

describe("pruneAcknowledgedComposerNativeEvents", () => {
  it("retains native events that arrive after the acknowledged render", () => {
    const snapshots = [
      { eventCount: 40, value: "a", selection: { start: 1, end: 1 } },
      { eventCount: 41, value: "ab", selection: { start: 2, end: 2 } },
    ];

    expect(pruneAcknowledgedComposerNativeEvents(snapshots, 40)).toEqual(snapshots);
  });

  it("retains the newest acknowledged snapshot so settled re-renders stay echoes", () => {
    const snapshots = [
      { eventCount: 40, value: "a", selection: { start: 1, end: 1 } },
      { eventCount: 41, value: "ab", selection: { start: 2, end: 2 } },
      { eventCount: 42, value: "abc", selection: { start: 3, end: 3 } },
    ];

    const pruned = pruneAcknowledgedComposerNativeEvents(snapshots, 42);
    expect(pruned).toEqual([snapshots[2]]);
    expect(isComposerNativeEcho("abc", { start: 3, end: 3 }, 42, pruned)).toBe(true);
  });
});

describe("assumeComposerControlledState", () => {
  it("keeps native events that raced past the controlled revision", () => {
    const snapshots = [
      { eventCount: 3, value: "typed", selection: { start: 5, end: 5 } },
      { eventCount: 4, value: "typed!", selection: { start: 6, end: 6 } },
    ];

    expect(assumeComposerControlledState(snapshots, 3, "")).toEqual([
      { eventCount: 3, value: "", selection: null },
      snapshots[1],
    ]);
  });
});

describe("typing immediately before an intercepted paste", () => {
  it("keeps the pre-paste React value behind the native paste revision", () => {
    const snapshots = [
      { eventCount: 0, value: "", selection: { start: 0, end: 0 } },
      { eventCount: 1, value: "typed", selection: { start: 5, end: 5 } },
      { eventCount: 2, value: "typed", selection: { start: 0, end: 5 } },
    ];
    expect(resolveComposerControlledEventCount("typed", { start: 5, end: 5 }, 2, snapshots)).toBe(
      1,
    );
    expect(isComposerNativeEcho("typed", { start: 0, end: 5 }, 2, snapshots)).toBe(true);
    expect(resolveComposerControlledEventCount("pasted", { start: 6, end: 6 }, 2, snapshots)).toBe(
      2,
    );
    expect(isComposerNativeEcho("pasted", { start: 6, end: 6 }, 2, snapshots)).toBe(false);
    expect(acknowledgeComposerNativeEvent(2, 1)).toBeNull();
  });
});

describe("acknowledgeComposerNativeEvent", () => {
  it("drops a native edit a send already read, so it cannot refill the cleared draft", () => {
    expect(acknowledgeComposerNativeEvent(76, 77)).toBe(77);
    expect(acknowledgeComposerNativeEvent(77, 77)).toBeNull();
  });

  it("drops pre-reset native events and accepts events stamped with the active reset generation", () => {
    expect(acknowledgeComposerNativeEvent(1, 2, 1, 0)).toBeNull();
    expect(acknowledgeComposerNativeEvent(1, 2, 1, 1)).toBe(2);
  });

  it("treats omitted resetGeneration from older native clients as current so typing continues after send", () => {
    const incoming = resolveComposerNativeResetGeneration(undefined, 1);
    expect(incoming).toBe(1);
    expect(acknowledgeComposerNativeEvent(1, 2, 1, incoming)).toBe(2);
    expect(resolveComposerNativeResetGeneration(0, 1)).toBe(0);
  });
});
