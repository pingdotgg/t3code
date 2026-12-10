import { beforeEach, describe, expect, it } from "vite-plus/test";

import { removeLocalStorageItem } from "~/hooks/useLocalStorage";
import { readSeenRevision, writeSeenRevision } from "./agentActivity";

describe("seen revisions", () => {
  beforeEach(() => removeLocalStorageItem("t2:spaces:seen-revisions"));

  it("reads null for a page never seen and the written revision after", () => {
    expect(readSeenRevision("env:page")).toBeNull();
    writeSeenRevision("env:page", 7);
    writeSeenRevision("env:other", 3);
    expect(readSeenRevision("env:page")).toBe(7);
    writeSeenRevision("env:page", 9);
    expect(readSeenRevision("env:page")).toBe(9);
    expect(readSeenRevision("env:other")).toBe(3);
  });

  it("keeps the 200 most recently seen pages", () => {
    for (let index = 0; index < 201; index++) writeSeenRevision(`env:page-${index}`, index);
    expect(readSeenRevision("env:page-0")).toBeNull();
    expect(readSeenRevision("env:page-1")).toBe(1);
    expect(readSeenRevision("env:page-200")).toBe(200);
  });
});
