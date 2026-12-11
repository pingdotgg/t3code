import { describe, expect, it } from "vite-plus/test";

import { m, type MessageResolver } from "~/i18n/messages";

import { PART_BUCKET_ORDER, partBucket, partBucketLabel } from "./initiativeProgress.logic";

const statuses = [
  ["merged", "merged"],
  ["mr-open", "review"],
  ["gate-pass", "review"],
  ["running", "progress"],
  ["gating", "progress"],
  ["gate-fail", "progress"],
  ["planned", "notStarted"],
  ["briefed", "notStarted"],
  ["specced", "notStarted"],
  ["queued", "notStarted"],
  ["a-future-status", "notStarted"],
  ["", "notStarted"],
] as const;

describe("partBucket", () => {
  it.each(statuses)("maps %s to %s without an unanswered decision", (status, expected) => {
    expect(partBucket(status, false)).toBe(expected);
  });

  it.each(statuses)("puts %s in waiting when the part has an unanswered decision", (status) => {
    expect(partBucket(status, true)).toBe("waiting");
  });
});

it("orders the buckets from merged through not started", () => {
  expect(PART_BUCKET_ORDER).toEqual(["merged", "review", "progress", "waiting", "notStarted"]);
});

describe("partBucketLabel", () => {
  it.each([
    ["merged", 0, "0 merged"],
    ["review", 1, "1 in review"],
    ["progress", 2, "2 in progress"],
    ["waiting", 3, "3 waiting on you"],
    ["notStarted", 4, "4 not started"],
    ["merged", Number.MAX_SAFE_INTEGER, "9007199254740991 merged"],
  ] as const)("labels %s at count %s", (bucket, count, expected) => {
    expect(partBucketLabel(bucket, count)).toBe(expected);
  });

  it("passes the count-bearing message through the caller's locale", () => {
    const resolve = ((message, variables) => `⟦${m(message, variables)}⟧`) as MessageResolver;
    expect(partBucketLabel("waiting", 7, resolve)).toBe("⟦7 waiting on you⟧");
  });
});
