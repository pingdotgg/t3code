import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultRoomPrompt,
  roomScheduleDraft,
  roomScheduleLinkSearch,
  roomScheduleSearch,
  withoutRoomSchedule,
} from "./roomSchedule";

const environmentId = EnvironmentId.make("laptop");
const room = {
  environmentId,
  threadId: ThreadId.make("bot-room:7d88b54f"),
  projectId: ProjectId.make("project-web"),
};

describe("a room's schedule link", () => {
  it("names the room's thread, its project and a prompt, and reads back the same", () => {
    const search = roomScheduleLinkSearch({ ...room, prompt: "@docs check the README" });
    expect(search).toEqual({
      environmentId,
      roomThreadId: room.threadId,
      roomProjectId: room.projectId,
      roomPrompt: "@docs check the README",
    });
    expect(roomScheduleSearch({ ...search })).toEqual({
      roomThreadId: room.threadId,
      roomProjectId: room.projectId,
      roomPrompt: "@docs check the README",
    });
  });

  it("drops what isn't a room link: no thread, a blank thread, a prompt that isn't text or is too long", () => {
    expect(roomScheduleSearch({})).toStrictEqual({});
    // Present but invalid: explicit undefined, so the router's merge can't keep the raw value.
    expect(roomScheduleSearch({ roomThreadId: "  ", roomProjectId: "p" })).toStrictEqual({
      roomThreadId: undefined,
      roomProjectId: undefined,
      roomPrompt: undefined,
    });
    expect(
      roomScheduleSearch({ roomThreadId: "t", roomProjectId: "p", roomPrompt: 7 }),
    ).toStrictEqual({
      roomThreadId: ThreadId.make("t"),
      roomProjectId: ProjectId.make("p"),
      roomPrompt: undefined,
    });
    expect(
      roomScheduleSearch({ roomThreadId: "t", roomProjectId: "p", roomPrompt: "x".repeat(16_001) }),
    ).toEqual({ roomThreadId: ThreadId.make("t"), roomProjectId: ProjectId.make("p") });
  });

  it("is taken off the search when the editor closes, leaving the rest", () => {
    expect(
      withoutRoomSchedule({
        environmentId,
        roomThreadId: room.threadId,
        roomProjectId: room.projectId,
        roomPrompt: "@docs hi",
      }),
    ).toEqual({ environmentId });
  });
});

describe("the editor a room link opens", () => {
  it("starts bound to the room's thread, continuing it, in the room's project, with the prompt", () => {
    expect(
      roomScheduleDraft({
        roomThreadId: room.threadId,
        roomProjectId: room.projectId,
        roomPrompt: "@docs check the README",
      }),
    ).toEqual({
      title: "Room: @docs check the README",
      prompt: "@docs check the README",
      projectId: room.projectId,
      threadId: room.threadId,
      threadMode: "continue",
      workspaceMode: "root",
    });
  });

  it("names the task Room: and the prompt's first line, cut to 60 characters", () => {
    const draft = roomScheduleDraft({
      roomThreadId: room.threadId,
      roomProjectId: room.projectId,
      roomPrompt: `@docs ${"a".repeat(80)}\nsecond line`,
    });
    expect(draft?.title).toBe(`Room: @docs ${"a".repeat(47)}…`);
    expect(draft?.title).toHaveLength(60);
  });

  it("is nothing without a room link", () => {
    expect(roomScheduleDraft({})).toBeNull();
    expect(roomScheduleDraft({ roomThreadId: room.threadId })).toBeNull();
  });
});

describe("a room's default prompt", () => {
  it("mentions the only bot, or every listening bot", () => {
    expect(defaultRoomPrompt(["docs"])).toBe("@docs ");
    expect(defaultRoomPrompt(["docs", "ship"])).toBe("@all ");
    expect(defaultRoomPrompt([])).toBe("");
  });
});
