import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { createMemoryStorage } from "../../lib/storage";
import {
  readStudioWindowOwnership,
  UNOWNED,
  withStudioWindowOwner,
  withStudioWindowSharedWith,
  writeStudioWindowOwnership,
} from "./studioWindowOwner";

const ENV = "env-a" as EnvironmentId;
const t = (id: string) => id as ThreadId;

describe("Studio window ownership storage", () => {
  it("survives a reload, keyed by the window's id", () => {
    const storage = createMemoryStorage();
    const ownership = withStudioWindowSharedWith(withStudioWindowOwner(t("t1")), t("t2"));
    writeStudioWindowOwnership("w1", ENV, ownership, storage);
    expect(readStudioWindowOwnership("w1", ENV, storage)).toEqual({
      owner: "t1",
      sharedWith: ["t2"],
    });
    expect(readStudioWindowOwnership("w2", ENV, storage)).toEqual(UNOWNED);
    // Cleared ownership stays cleared.
    writeStudioWindowOwnership("w1", ENV, withStudioWindowOwner(null), storage);
    expect(readStudioWindowOwnership("w1", ENV, storage)).toEqual(UNOWNED);
  });

  it("ignores a record for another environment or one that doesn't parse", () => {
    const storage = createMemoryStorage();
    writeStudioWindowOwnership("w1", ENV, withStudioWindowOwner(t("t1")), storage);
    expect(readStudioWindowOwnership("w1", "env-b" as EnvironmentId, storage)).toEqual(UNOWNED);
    storage.setItem("thehub:studio-windows:v1", "{not json");
    expect(readStudioWindowOwnership("w1", ENV, storage)).toEqual(UNOWNED);
  });

  it("keeps the most recently changed windows", () => {
    const storage = createMemoryStorage();
    for (let index = 0; index < 25; index += 1) {
      writeStudioWindowOwnership(`w${index}`, ENV, withStudioWindowOwner(t("t1")), storage, index);
    }
    expect(readStudioWindowOwnership("w4", ENV, storage)).toEqual(UNOWNED);
    expect(readStudioWindowOwnership("w5", ENV, storage).owner).toBe("t1");
  });

  it("never shares a window with its owner, nor shares one without an owner", () => {
    expect(withStudioWindowSharedWith(UNOWNED, t("t2"))).toEqual(UNOWNED);
    const owned = withStudioWindowOwner(t("t1"));
    expect(withStudioWindowSharedWith(owned, t("t1"))).toEqual(owned);
  });
});
