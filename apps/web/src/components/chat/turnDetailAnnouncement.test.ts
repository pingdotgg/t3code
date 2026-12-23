import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScreenReaderAnnouncements } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import {
  nextTurnDetailAnnouncement,
  turnDetail,
  type TurnDetailMemory,
  type TurnDetailSnapshot,
  type TurnMessage,
} from "./turnDetailAnnouncement";

const run = RunId.make("run-1");
const at = "2026-01-01T00:00:00.000Z";

function message(
  id: string,
  role: "user" | "assistant",
  fields: Partial<Extract<TimelineEntry, { kind: "message" }>["message"]> = {},
): TimelineEntry {
  return {
    kind: "message",
    id,
    createdAt: at,
    message: {
      id: MessageId.make(id),
      role,
      text: id,
      runId: role === "assistant" ? run : null,
      streaming: false,
      createdAt: at,
      updatedAt: at,
      ...fields,
    },
  };
}

function work(id: string, fields: Partial<WorkLogEntry> = {}): TimelineEntry {
  return {
    kind: "work",
    id,
    createdAt: at,
    entry: { id, createdAt: at, runId: run, label: id, tone: "tool", ...fields },
  };
}

const prompt = message("prompt", "user");
const command = (id: string, fields: Partial<WorkLogEntry> = {}) =>
  work(id, {
    itemType: "command_execution",
    command: "git status",
    toolLifecycleStatus: "inProgress",
    ...fields,
  });

describe("turnDetail", () => {
  it.each<{
    name: string;
    entries: ReadonlyArray<TimelineEntry>;
    activity: string | null;
  }>([
    { name: "a running command", entries: [prompt, command("git")], activity: "Running git" },
    {
      name: "a file change, with the verb its icon stands for",
      entries: [prompt, work("edit", { itemType: "file_change", changedFiles: ["search.ts"] })],
      activity: "Editing search.ts",
    },
    {
      name: "nothing once the agent is writing again",
      entries: [prompt, command("git"), message("reply", "assistant", { streaming: true })],
      activity: null,
    },
    {
      name: "nothing from the turn before",
      entries: [message("earlier", "user"), command("git"), prompt],
      activity: null,
    },
  ])("names $name", ({ entries, activity }) => {
    expect(turnDetail(entries, undefined, null).activity).toBe(activity);
  });

  it.each<{
    name: string;
    entries: ReadonlyArray<TimelineEntry>;
    finished: ReadonlyArray<string>;
  }>([
    {
      name: "a message the agent kept working after, but not its last",
      entries: [
        prompt,
        message("first", "assistant"),
        command("git"),
        message("last", "assistant"),
      ],
      finished: ["first"],
    },
    {
      name: "a message once the next one starts",
      entries: [
        prompt,
        message("first", "assistant"),
        message("second", "assistant", { streaming: true }),
      ],
      finished: ["first"],
    },
  ])("counts $name as finished", ({ entries, finished }) => {
    const { messages } = turnDetail(entries, undefined, null);
    expect(messages.filter((spoken) => spoken.finished).map((spoken) => spoken.text)).toEqual(
      finished,
    );
  });

  it.each<{ name: string; knownTailId: string | null; fresh: ReadonlyArray<boolean> }>([
    { name: "after the entry last seen", knownTailId: "seen", fresh: [false, true] },
  ])("marks messages as fresh $name", ({ knownTailId, fresh }) => {
    const entries = [
      prompt,
      message("loaded", "assistant"),
      command("seen"),
      message("new", "assistant"),
      command("git"),
    ];
    expect(
      turnDetail(entries, undefined, knownTailId).messages.map((spoken) => spoken.fresh),
    ).toEqual(fresh);
  });
});

type Frame = Pick<TurnDetailSnapshot, "status" | "activity" | "messages">;
const said = (id: string, finished = true, fresh = false): TurnMessage => ({
  id,
  text: id,
  finished,
  fresh,
});
const frame = (
  activity: string | null,
  messages: ReadonlyArray<TurnMessage> = [],
  status: TurnDetailSnapshot["status"] = "working",
): Frame => ({ status, activity, messages });

function speak(level: ScreenReaderAnnouncements, frames: ReadonlyArray<Frame>) {
  let memory: TurnDetailMemory | null = null;
  const spoken: string[] = [];
  for (const next of frames) {
    const result = nextTurnDetailAnnouncement(memory, { ...next, level, tailId: null });
    memory = result.memory;
    spoken.push(...result.messages);
    if (result.activity !== null) spoken.push(result.activity);
  }
  return spoken;
}

describe("nextTurnDetailAnnouncement", () => {
  const turn = [
    frame(null),
    frame("Running git", [said("first", false)]),
    frame("Running git", [said("first", false)]),
    frame("Reading a.ts", [said("first"), said("second", false)]),
    frame(null, [said("first"), said("second")]),
  ];

  it.each<{ level: ScreenReaderAnnouncements; spoken: ReadonlyArray<string> }>([
    { level: "status", spoken: [] },
    { level: "messages", spoken: ["T3 Code: first", "T3 Code: second"] },
    {
      level: "everything",
      spoken: ["Running git", "T3 Code: first", "Reading a.ts", "T3 Code: second"],
    },
  ])("says each message and step once at the $level level", ({ level, spoken }) => {
    expect(speak(level, turn)).toEqual(spoken);
  });

  it("speaks a Codex question block without its delimiters", () => {
    const text = ":::question_for_user{recommend=1}\n\nHow often?\n\n:::";
    const detail = (entries: ReadonlyArray<TimelineEntry>): TurnDetailSnapshot => ({
      ...turnDetail(entries, undefined, "prompt"),
      level: "messages",
      status: "working",
    });
    const before = nextTurnDetailAnnouncement(null, detail([prompt]));
    const reply = message("reply", "assistant", { text });
    const after = nextTurnDetailAnnouncement(
      before.memory,
      detail([prompt, reply, command("git")]),
    );
    expect(after.messages).toEqual(["T3 Code: How often?"]);
  });

  it("stays silent about what was there when the thread opened", () => {
    expect(
      speak("everything", [
        frame("Running git", [said("first")]),
        frame("Running git", [said("first")]),
        frame("Reading a.ts", [said("first"), said("second", true, true)]),
      ]),
    ).toEqual(["T3 Code: second", "Reading a.ts"]);
  });
});
