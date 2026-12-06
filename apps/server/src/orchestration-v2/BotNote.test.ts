import { type Bot, resolveSpeakingBot } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { botNote } from "./BotNote.ts";

const bot = (id: string, name: string, role: string, members?: ReadonlyArray<string>): Bot => ({
  id,
  name,
  role,
  ...(members === undefined ? {} : { members }),
});

const atlas = bot("atlas", "Atlas", "team lead");
const forge = bot("forge", "Forge", "builder");
const pulse = bot("pulse", "Pulse", "");
const launch = bot("launch", "launch", "Friday launch", ["atlas", "forge", "pulse"]);
const bots = [atlas, forge, pulse, launch];

describe("botNote", () => {
  it("introduces a bot in its own chat and names the bots it can message", () => {
    expect(botNote(bots, "forge")).toBe(
      "You are Forge, the user's builder. This is your ongoing chat with them. You can message Atlas (team lead), Pulse, launch (Friday launch) with `t3_bot_message`. When another bot messages you, reply in its thread with `t3_thread_send` once you finish. Read your notes from earlier chats with `t3_bot_notes` when this work may build on them, and save what a later chat should know.",
    );
  });

  it("runs a group chat as its first member, leading the others", () => {
    expect(botNote(bots, "launch")).toMatch(
      /^You are Atlas, the user's team lead, leading the "launch" group chat about Friday launch with Forge \(builder\), Pulse\. Hand members their parts with `t3_bot_message`/,
    );
    expect(resolveSpeakingBot(bots, "launch")?.speaker.id).toBe("atlas");
  });

  it("skips a group's members that were deleted", () => {
    const gone = bot("launch", "launch", "", ["ghost", "forge"]);
    expect(resolveSpeakingBot([forge, gone], "launch")?.speaker.id).toBe("forge");
    expect(resolveSpeakingBot([gone], "launch")).toBeNull();
  });

  it("says nothing outside a known bot's chat", () => {
    expect(botNote(bots, null)).toBe("");
    expect(botNote(bots, "deleted")).toBe("");
  });
});
