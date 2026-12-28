import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { STUDIO_APPS } from "@t3tools/contracts/studio";
import { describe, expect, it } from "vite-plus/test";

import {
  newStudioWindowTarget,
  parseStudioWindowSearch,
  pruneStudioWindowSessions,
  studioWindowHref,
} from "./studioWindow";
import { studioWindowScope } from "./studioStore";

const environmentId = EnvironmentId.make("env-1");
const appId = STUDIO_APPS[0]!.id;
const windowId = "0f8c2a4e-1b7d-4c3e-9a51-6d2e8f0b7c19";

describe("studio window URL", () => {
  it("reads back what it builds, workspace root included", () => {
    const url = new URL(
      studioWindowHref({ environmentId, windowId, appId, workspaceRoot: "/repo/a b" }),
      "http://localhost",
    );
    expect(url.pathname).toBe("/studio");
    expect(parseStudioWindowSearch(Object.fromEntries(url.searchParams))).toEqual({
      environmentId,
      windowId,
      app: appId,
      cwd: "/repo/a b",
    });
  });

  it("drops an unknown app or a non-string workspace, and rejects a missing environment or window", () => {
    expect(
      parseStudioWindowSearch({ environmentId: "env-1", w: windowId, app: "nope", cwd: 3 }),
    ).toEqual({ environmentId, windowId });
    expect(parseStudioWindowSearch({ w: windowId, app: appId })).toBeNull();
    expect(parseStudioWindowSearch({ environmentId: "env-1" })).toBeNull();
    expect(parseStudioWindowSearch({ environmentId: "env-1", w: "../x" })).toBeNull();
  });
});

describe("studio windows", () => {
  it("gives every window its own name and id", () => {
    const first = newStudioWindowTarget();
    const second = newStudioWindowTarget();
    expect(first.name).toBe(`thehub-studio:${first.windowId}`);
    expect(second.windowId).not.toBe(first.windowId);
    expect(parseStudioWindowSearch({ environmentId: "env-1", w: first.windowId })).toEqual({
      environmentId,
      windowId: first.windowId,
    });
  });

  it("forgets the oldest windows' sessions past the cap and keeps thread sessions", () => {
    const sessions = {
      [studioWindowScope("a")]: 1,
      "env:thread-1": 2,
      [studioWindowScope("b")]: 3,
      [studioWindowScope("c")]: 4,
    };
    expect(pruneStudioWindowSessions(sessions, 2)).toEqual({
      "env:thread-1": 2,
      [studioWindowScope("b")]: 3,
      [studioWindowScope("c")]: 4,
    });
    expect(pruneStudioWindowSessions(sessions, 3)).toBe(sessions);
  });
});
