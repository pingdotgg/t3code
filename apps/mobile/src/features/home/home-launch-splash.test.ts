import { expect, it, vi } from "vite-plus/test";

import {
  createLaunchSplashHomeRows,
  createPostSplashGate,
  isPostLaunchIdleReady,
  markPostLaunchIdleReady,
  onPostLaunchIdleReady,
  splashCanHide,
} from "./home-launch-splash";

const launched = {
  preferencesReady: true,
  shellCachesRead: true,
  homeRowsPending: false,
  waitEnded: false,
};

it.each([
  {
    name: "hides when the cached shells are read and no rows wait for layout",
    input: launched,
    hides: true,
  },
  {
    name: "hides immediately when bootSnapshotReady is true even before full shell caches finish",
    input: { ...launched, shellCachesRead: false, bootSnapshotReady: true },
    hides: true,
  },
  {
    name: "waits while Home still lays out rows even when bootSnapshotReady is true",
    input: { ...launched, shellCachesRead: false, bootSnapshotReady: true, homeRowsPending: true },
    hides: false,
  },
  {
    name: "waits while Home still lays out the cached rows",
    input: { ...launched, homeRowsPending: true },
    hides: false,
  },
  {
    name: "waits for the cached shells when Home has no rows yet",
    input: { ...launched, shellCachesRead: false },
    hides: false,
  },
  {
    name: "stops waiting for rows at the limit",
    input: { ...launched, homeRowsPending: true, waitEnded: true },
    hides: true,
  },
  {
    name: "stops waiting for a cache read that fails at the limit",
    input: { ...launched, shellCachesRead: false, homeRowsPending: true, waitEnded: true },
    hides: true,
  },
  {
    name: "waits while workspaceColumnsReady is false even when bootSnapshotReady is true",
    input: {
      ...launched,
      shellCachesRead: false,
      bootSnapshotReady: true,
      workspaceColumnsReady: false,
    },
    hides: false,
  },
  {
    name: "stops waiting for workspaceColumnsReady at the limit",
    input: {
      ...launched,
      workspaceColumnsReady: false,
      waitEnded: true,
    },
    hides: true,
  },
  {
    name: "waits for preferences even after the limit",
    input: { ...launched, preferencesReady: false, waitEnded: true },
    hides: false,
  },
])("the launch splash $name", ({ input, hides }) => {
  expect(splashCanHide(input)).toBe(hides);
});

it("the launch splash is held only while a Home list has rows to lay out", () => {
  const rows = createLaunchSplashHomeRows();
  const onChange = vi.fn();
  rows.subscribe(onChange);

  const release = rows.hold();
  expect(rows.pending()).toBe(true);
  // The server answered with no rows, or the list unmounted, before its first layout.
  release();
  expect(rows.pending(), "a list that lost its rows releases the splash").toBe(false);
  expect(onChange).toHaveBeenCalledTimes(2);

  const releaseLater = rows.hold();
  const releaseOther = rows.hold();
  releaseLater();
  release();
  expect(rows.pending(), "another list still has rows to lay out").toBe(true);

  rows.settle();
  expect(rows.pending()).toBe(false);
  releaseOther();
  rows.hold();
  expect(rows.pending(), "a list that mounts after the launch holds nothing").toBe(false);
});

it("post-splash gate flips immediately on markReady and fires fallback timer if splash never hides", () => {
  vi.useFakeTimers();
  try {
    const onGateReady = vi.fn();
    const gate = createPostSplashGate({ fallbackDelayMs: 500, onReady: onGateReady });
    const listener = vi.fn();
    const cancel = gate.onReady(listener);
    expect(gate.isReady()).toBe(false);
    expect(listener).not.toHaveBeenCalled();

    gate.markReady();
    expect(gate.isReady()).toBe(true);
    expect(onGateReady).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);

    // Late listeners run immediately once ready.
    const late = vi.fn();
    gate.onReady(late);
    expect(late).toHaveBeenCalledTimes(1);
    cancel();
    gate.dispose();

    // Without markReady(), the safety fallback flips the gate true.
    const fallbackGate = createPostSplashGate({ fallbackDelayMs: 500 });
    const fallbackListener = vi.fn();
    fallbackGate.onReady(fallbackListener);
    vi.advanceTimersByTime(499);
    expect(fallbackGate.isReady()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(fallbackGate.isReady()).toBe(true);
    expect(fallbackListener).toHaveBeenCalledTimes(1);
    fallbackGate.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it("post-launch idle gate notifies subscribers once markPostLaunchIdleReady runs", () => {
  const listener = vi.fn();
  const cancel = onPostLaunchIdleReady(listener);
  expect(isPostLaunchIdleReady()).toBe(false);
  expect(listener).not.toHaveBeenCalled();

  markPostLaunchIdleReady();
  expect(isPostLaunchIdleReady()).toBe(true);
  expect(listener).toHaveBeenCalledTimes(1);

  cancel();
});
