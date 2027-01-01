// oxlint-disable effecttsgo/node-builtin-import -- counts real inbox file opens to verify batch lookup sharing.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  antigravitySubagentLaunches,
  createAntigravityNativeCompactionReader,
  describeAntigravitySubagentLaunches,
  makeAntigravitySubagentTranscriptBatch,
  readAntigravityChildrenAtWork,
  readAntigravityChildWork,
  readAntigravityDetachedChildrenAtWork,
  readAntigravityPendingReply,
  readAntigravityPromptBackgroundActivity,
  readAntigravitySubagentTranscript,
  transcriptToSubagentEntries,
} from "./AntigravityChildWork.ts";
import { sanitizeAntigravityToolPayload } from "./AntigravityProtocol.ts";
import {
  autoApproved,
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  ROOT,
  transcriptLines,
} from "./AntigravityChildWork.testkit.ts";

const read = (
  profileDirectory: string,
  nativeTaskId: string,
  launch: { readonly title: string | null; readonly prompt: string } = {
    title: null,
    prompt: "Readme check",
  },
  siblings: ReadonlyArray<{
    readonly nativeTaskId: string;
    readonly title: string | null;
    readonly prompt: string;
  }> = [],
) =>
  readAntigravityChildWork({
    profileDirectory,
    rootSessionId: ROOT,
    nativeTaskId,
    launch,
    siblings,
  });

// Shapes as agy 1.5.25 writes them when a server restart or the user's Stop ends a detached child.
const STOPPED_AT = "2026-12-06T23:14:17.452478Z";
const BEFORE_STOP = "2026-12-06T23:14:10Z";
const stopNotice = (reason: string) => ({
  id: "stop-notice",
  recipient: ROOT,
  sender: "system",
  priority: "MESSAGE_PRIORITY_LOW",
  timestamp: STOPPED_AT,
  content: `[Notice] All your subagents and background tasks have been stopped due to ${reason}. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.`,
});
const launchStep = {
  step_index: 0,
  source: "SYSTEM",
  type: "SYSTEM_MESSAGE",
  status: "DONE",
  created_at: "2026-12-06T23:13:53Z",
  content: "Run the task in the background and wait for it.",
};
const taskWake = {
  id: "task-wake",
  sender: `${CHILD}/task-2`,
  recipient: CHILD,
  priority: "MESSAGE_PRIORITY_HIGH",
  timestamp: "2026-12-06T23:14:10.120Z",
  content: "Background task task-2 finished.",
};
type StoppedCase = {
  readonly name: string;
  readonly reason: string;
  readonly lastStep: Readonly<Record<string, unknown>>;
  readonly childMessages?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly unread?: ReadonlyArray<string>;
};
// One row per stopped child seen live; per-shape checks missed each of them.
const STOPPED_CASES: ReadonlyArray<StoppedCase> = [
  {
    name: "a response waiting on the background task the stop killed",
    reason: "user force cancellation",
    lastStep: { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: BEFORE_STOP },
    // agy reports the killed task after the notice, at low priority, without waking the child.
    childMessages: [
      {
        id: "task-killed",
        sender: `${CHILD}/task-2`,
        recipient: CHILD,
        priority: "MESSAGE_PRIORITY_LOW",
        timestamp: "2026-12-06T23:14:17.467040Z",
        content: "Background task task-2 was stopped.",
      },
    ],
    unread: ["task-killed"],
  },
  {
    name: "a tool call the stop cut off",
    reason: "user force cancellation",
    lastStep: { step_index: 1, type: "GENERIC", status: "CANCELED", created_at: BEFORE_STOP },
  },
  {
    name: "a response the stop cut off",
    reason: "user force cancellation",
    lastStep: {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "CANCELED",
      created_at: BEFORE_STOP,
    },
  },
  {
    name: "a dequeued wake it never answered",
    reason: "server restart",
    lastStep: {
      step_index: 1,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: BEFORE_STOP,
      content: `<SYSTEM_MESSAGE>[Message] sender=${CHILD}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Background task task-2 finished.</SYSTEM_MESSAGE>`,
    },
    childMessages: [taskWake],
  },
];

/** A detached child launched by ROOT as `call_child`, with the given transcript tail and inboxes. */
const detachedChildProfile = (input: {
  readonly swarm?: boolean;
  readonly swarmMember?: Readonly<Record<string, unknown>>;
  readonly lastStep: Readonly<Record<string, unknown>>;
  readonly childMessages?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly unread?: ReadonlyArray<string>;
  readonly parentMessages?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-stopped-" });
    const write = (segments: ReadonlyArray<string>, body: string) => {
      const file = path.join(profile, "antigravity-acp", "brain", ...segments);
      return fs
        .makeDirectory(path.dirname(file), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(file, body)));
    };
    yield* write(
      [ROOT, ".system_generated", "subagents", `${CHILD}.json`],
      JSON.stringify({
        conversationId: CHILD,
        subagentDescriptor: { typeName: "self", role: "self" },
        state: "SUBAGENT_STATE_ALIVE",
      }),
    );
    if (input.swarm) {
      yield* write(
        [ROOT, ".system_generated", "swarm", "members.json"],
        JSON.stringify({
          members: {
            monitor: {
              conversation_id: CHILD,
              phase: "RUNNING",
              wake_mode: "working",
              ...input.swarmMember,
            },
          },
        }),
      );
    }
    const childMessages = [
      {
        id: "launch",
        sender: ROOT,
        recipient: CHILD,
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-12-06T23:13:53.264Z",
        content: launchStep.content,
        sourceMetadata: {
          tool: {
            conversationId: ROOT,
            toolCall: {
              id: "call_child",
              name: input.swarm ? "swarm" : "invoke_subagent",
              argumentsJson: JSON.stringify(
                input.swarm
                  ? { action: "add", name: "monitor", brief: launchStep.content }
                  : { Role: "self", Prompt: launchStep.content },
              ),
            },
          },
        },
      },
      ...(input.childMessages ?? []),
    ];
    for (const message of childMessages) {
      yield* write(
        [CHILD, ".system_generated", "messages", `${String(message.id)}.json`],
        JSON.stringify(message),
      );
    }
    const unread = new Set(input.unread ?? []);
    yield* write(
      [CHILD, ".system_generated", "messages", "read.json"],
      JSON.stringify(
        Object.fromEntries(
          childMessages.map((message) => [String(message.id), !unread.has(String(message.id))]),
        ),
      ),
    );
    yield* write(
      [CHILD, ".system_generated", "logs", "transcript.jsonl"],
      [launchStep, input.lastStep].map((step) => `${JSON.stringify(step)}\n`).join(""),
    );
    for (const message of input.parentMessages ?? []) {
      yield* write(
        [ROOT, ".system_generated", "messages", `${String(message.id)}.json`],
        JSON.stringify(message),
      );
    }
    return profile;
  });

/** The child's launch call ids each reader still counts as at work. */
const childAtWork = (profileDirectory: string) =>
  Effect.all([
    readAntigravityChildrenAtWork({
      profileDirectory,
      rootSessionId: ROOT,
      toolCallIds: ["call_child"],
    }).pipe(Effect.map((report) => report.atWork)),
    readAntigravityDetachedChildrenAtWork({ profileDirectory, rootSessionId: ROOT }).pipe(
      Effect.map((children) => children.map((child) => child.nativeTaskId)),
    ),
  ]);
const AT_WORK = [["call_child"], ["call_child"]];
const STOPPED = [[], []];

it.layer(NodeServices.layer)("readAntigravityChildWork", (it) => {
  it.effect("follows an auto-approved call id through its planner step to the record", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({ steps: autoApproved });
      const [child, ...rest] = yield* read(profile, `${ROOT}:1`);
      expect(rest).toEqual([]);
      expect(child).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      // The launch envelope repeats the prompt shown above, so the steps start with the child's work.
      expect(child?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "view_file",
        "2: child read marker 4242",
        "marker 4242 found",
      ]);
      expect(child?.steps?.[0]?.toolCalls[0]?.input).toBe('{"AbsolutePath":"/project/README.md"}');
    }),
  );

  it.effect("matches a permission-prompt call by its launch text, only when unique", () =>
    Effect.gen(function* () {
      const other = { role: "Test Runner", prompt: "Run the tests" };
      const long = { role: "Long Reader", prompt: `Read this:\n🚀${"x".repeat(7_999)}` };
      // A role's leading byte order mark is part of its text.
      const marked = { role: "\uFEFFMarked", prompt: "Check the mark" };
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
          [
            8,
            127,
            invokeStep({ callId: "w", launches: [long], children: [{ id: CHILD, logUri }] }),
          ],
          [
            10,
            127,
            invokeStep({ callId: "v", launches: [marked], children: [{ id: CHILD, logUri }] }),
          ],
          [
            4,
            127,
            invokeStep({ callId: "y", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
          [
            6,
            127,
            invokeStep({ callId: "z", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      const matched = yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]));
      expect(matched.map((child) => child.role)).toEqual([LAUNCH.role]);
      // T3 knows a second batch with this text that the agent has not recorded yet.
      const twin = { nativeTaskId: "f00d", ...describeAntigravitySubagentLaunches([LAUNCH]) };
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]), [twin]),
      ).toEqual([]);
      // T3 stores the launch from the bounded tool payload, which keeps only a long prompt's tail.
      const stored = antigravitySubagentLaunches(
        sanitizeAntigravityToolPayload({ Subagents: [{ Role: long.role, Prompt: long.prompt }] }),
      );
      const longMatch = yield* read(profile, opaque, describeAntigravitySubagentLaunches(stored!));
      expect(longMatch.map((child) => child.prompt)).toEqual([long.prompt]);
      const savedLaunch = {
        title: long.role,
        prompt: `[Earlier output truncated]\n\n\uDE80${"x".repeat(7_999)}`,
      };
      expect((yield* read(profile, opaque, savedLaunch)).map((child) => child.prompt)).toEqual([
        long.prompt,
      ]);
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([marked])),
      ).toHaveLength(1);
      expect(yield* read(profile, opaque, { title: "Marked", prompt: marked.prompt })).toEqual([]);
      expect(yield* read(profile, opaque, describeAntigravitySubagentLaunches([other]))).toEqual(
        [],
      );
      expect(yield* read(profile, opaque, { title: null, prompt: "Readme check" })).toEqual([]);
    }),
  );

  it.effect("reads no transcript outside the child's own profile path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-outside-" });
      const secret = path.join(outside, "transcript.jsonl");
      yield* fs.writeFileString(secret, JSON.stringify(transcriptLines[3]) + "\n");
      const named = yield* makeProfile({
        steps: () => autoApproved(NodeURL.pathToFileURL(secret).href),
      });
      const [namedChild] = yield* read(named.profile, `${ROOT}:1`);
      expect(namedChild?.role).toBe(LAUNCH.role);
      expect(namedChild?.steps).toBeNull();

      const linked = yield* makeProfile({ steps: autoApproved });
      yield* fs.remove(linked.transcriptPath);
      yield* fs.symlink(secret, linked.transcriptPath);
      const [linkedChild] = yield* read(linked.profile, `${ROOT}:1`);
      expect(linkedChild?.steps).toBeNull();
    }),
  );

  it.effect("reads only the tail of a large transcript", () =>
    Effect.gen(function* () {
      const filler = JSON.stringify({
        step_index: 0,
        type: "VIEW_FILE",
        status: "DONE",
        content: "x".repeat(10_000),
      });
      const { profile } = yield* makeProfile({
        steps: autoApproved,
        transcript: `${Array.from({ length: 40 }, () => filler).join("\n")}\n${JSON.stringify(transcriptLines[3])}\n`,
      });
      const [child] = yield* read(profile, `${ROOT}:1`);
      expect(child?.truncated).toBe(true);
      expect(child?.steps?.length).toBeLessThan(40);
      expect(child?.steps?.at(-1)?.text).toBe("marker 4242 found");
      expect(child?.steps?.[0]?.text?.length).toBeLessThanOrEqual(4_001);

      const lastLine = JSON.stringify(transcriptLines[3]) + "\n";
      const step = { step_index: 2, type: "VIEW_FILE", content: "" };
      const remaining = 256 * 1024 - Buffer.byteLength(JSON.stringify(step) + "\n" + lastLine);
      const firstLine = JSON.stringify({
        ...step,
        content: "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2),
      });
      const aligned = yield* makeProfile({
        steps: autoApproved,
        transcript: `${filler}\n${firstLine}\n${lastLine}`,
      });
      const [alignedChild] = yield* read(aligned.profile, `${ROOT}:1`);
      expect(alignedChild).toMatchObject({
        truncated: true,
        steps: [{ index: 2 }, { index: 3 }],
      });

      const paddedLine = firstLine.padEnd(firstLine.length + Buffer.byteLength(lastLine) + 1);
      const undelimited = yield* makeProfile({
        steps: autoApproved,
        transcript: filler + paddedLine,
      });
      const [undelimitedChild] = yield* read(undelimited.profile, `${ROOT}:1`);
      expect(undelimitedChild).toMatchObject({ truncated: true, steps: [] });
    }),
  );

  it.effect("follows a detached 1.5 launch id through the child's inbox to its transcript", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-detached-" });
      const sibling = "b468c0e1-d2f3-4a5b-6c7d-8e9f0a1b2c3d";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const writeTranscript = (
        conversationId: string,
        lines: ReadonlyArray<Record<string, unknown>>,
      ) => {
        const file = path.join(
          profile,
          "antigravity-acp",
          "brain",
          conversationId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n"),
            ),
          );
      };

      // Matches real agy 1.5.12 records (no legacy step_type=127 database row).
      yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
        conversationId: CHILD,
        subagentDescriptor: { typeName: "research", role: LAUNCH.role },
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            conversationId: ROOT,
            stepIndex: 2,
            toolCall: {
              id: "call_11340266277043349041",
              name: "invoke_subagent",
              argumentsJson: JSON.stringify({
                TypeName: "research",
                Role: LAUNCH.role,
                Prompt: LAUNCH.prompt,
              }),
            },
          },
        },
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "read.json"], { launch: true });
      yield* writeTranscript(CHILD, [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${ROOT} content=${LAUNCH.prompt}\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/project/README.md"' } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: "2: MAGIC_TOKEN=probe-38478-ok",
        },
      ]);

      // A second detached child without argumentsJson falls back to descriptor role + message content.
      yield* writeJson([ROOT, ".system_generated", "subagents", `${sibling}.json`], {
        conversationId: sibling,
        subagentDescriptor: { typeName: "research", role: "Line Counter" },
      });
      yield* writeJson([sibling, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: "Count lines in README.md",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_22340266277043349042", name: "invoke_subagent" },
          },
        },
      });
      // A follow-up send_message must not be treated as a launch.
      yield* writeJson([sibling, ".system_generated", "messages", "followup.json"], {
        sender: ROOT,
        content: "Also check LICENSE",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_followup", name: "send_message" },
          },
        },
      });

      const [first, ...firstRest] = yield* read(profile, "call_11340266277043349041", {
        title: LAUNCH.role,
        prompt: LAUNCH.prompt,
      });
      expect(firstRest).toEqual([]);
      expect(first).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      expect(first?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "read_file",
        "2: MAGIC_TOKEN=probe-38478-ok",
      ]);
      expect(first?.steps?.[0]?.toolCalls[0]?.input).toBe('{"Path":"/project/README.md"}');

      // Missing transcript still returns the proven child with steps: null.
      const [second] = yield* read(profile, "call_22340266277043349042", {
        title: "Line Counter",
        prompt: "Count lines in README.md",
      });
      expect(second).toEqual({
        conversationId: sibling,
        role: "Line Counter",
        prompt: "Count lines in README.md",
        steps: null,
        truncated: false,
      });

      // Unknown id and send_message id return nothing.
      expect(yield* read(profile, "call_unknown")).toEqual([]);
      expect(yield* read(profile, "call_followup")).toEqual([]);

      // Another child claiming the same toolCall id makes ownership ambiguous.
      yield* writeJson([sibling, ".system_generated", "messages", "dup.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_11340266277043349041", name: "invoke_subagent" },
          },
        },
      });
      expect(yield* read(profile, "call_11340266277043349041")).toEqual([]);
    }),
  );

  it.effect("counts a detached child killed before it reported as no longer at work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-killed-" });
      const killed = "0a591388-d9d9-439d-a2a0-90932fd25b39";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const child = (conversationId: string, state: string, callId: string) =>
        Effect.all([
          writeJson([ROOT, ".system_generated", "subagents", `${conversationId}.json`], {
            conversationId,
            subagentDescriptor: { typeName: "research", role: LAUNCH.role },
            state,
          }),
          writeJson([conversationId, ".system_generated", "messages", "launch.json"], {
            sender: ROOT,
            content: LAUNCH.prompt,
            sourceMetadata: {
              tool: { conversationId: ROOT, toolCall: { id: callId, name: "invoke_subagent" } },
            },
          }),
        ]);

      // agy 1.5.13 `manage_subagents(kill)` only rewrites the record's state; nothing reaches the parent's inbox.
      yield* child(CHILD, "SUBAGENT_STATE_ALIVE", "call_alive");
      yield* child(killed, "SUBAGENT_STATE_KILLED", "call_killed");

      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_alive", "call_killed"],
        }),
      ).toEqual({ atWork: ["call_alive"], parked: [], ended: ["call_killed"] });
    }),
  );

  it.effect("counts a detached child the runtime reported idle as no longer at work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-idle-" });
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };

      // Shapes as agy 1.5.19 writes them when a `self` child ends its turn without send_message:
      // the record stays ALIVE and the parent's inbox gets a `system` notice naming the child.
      yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
        conversationId: CHILD,
        subagentDescriptor: { typeName: "self", role: "self" },
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: "Reply directly with PONG. Do not call send_message.",
        sourceMetadata: {
          tool: { conversationId: ROOT, toolCall: { id: "call_idle", name: "invoke_subagent" } },
        },
      });
      yield* writeJson([ROOT, ".system_generated", "messages", "idle.json"], {
        id: "idle",
        recipient: ROOT,
        sender: "system",
        priority: "MESSAGE_PRIORITY_HIGH",
        content: `Subagent ${CHILD} has gone idle. This was the subagent's most recent response: PONG`,
        sourceMetadata: {
          conversationId: CHILD,
          stepIndex: 1,
          rootConversationId: ROOT,
          contentKind: "CONTENT_KIND_CONVERSATION",
        },
      });

      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_idle"],
        }),
      ).toEqual({ atWork: [], parked: [], ended: [] });
    }),
  );

  it.effect("keeps tracking a detached child past 8,192 read inbox messages", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-full-inbox-" });
      const generated = (id: string, directory: string) =>
        path.join(profile, "antigravity-acp", "brain", id, ".system_generated", directory);
      const rootInbox = generated(ROOT, "messages");
      const subagents = generated(ROOT, "subagents");
      const childInbox = generated(CHILD, "messages");
      yield* Effect.forEach([rootInbox, subagents, childInbox], (directory) =>
        fs.makeDirectory(directory, { recursive: true }),
      );
      yield* fs.writeFileString(
        path.join(subagents, `${CHILD}.json`),
        JSON.stringify({ conversationId: CHILD, state: "SUBAGENT_STATE_ALIVE" }),
      );
      yield* fs.writeFileString(
        path.join(childInbox, "launch.json"),
        JSON.stringify({
          sender: ROOT,
          timestamp: "2026-12-08T16:35:29.000Z",
          content: LAUNCH.prompt,
          sourceMetadata: {
            tool: {
              conversationId: ROOT,
              toolCall: {
                id: "call_alive",
                name: "invoke_subagent",
                argumentsJson: JSON.stringify({ Role: LAUNCH.role, Prompt: LAUNCH.prompt }),
              },
            },
          },
        }),
      );
      const ids = Array.from({ length: 8_193 }, (_, index) => `msg-${index}`);
      yield* Effect.forEach(
        ids,
        (id) =>
          fs.writeFileString(
            path.join(rootInbox, `${id}.json`),
            JSON.stringify({
              id,
              sender: `${ROOT}/task-1`,
              priority: "MESSAGE_PRIORITY_LOW",
              timestamp: "2026-12-08T16:00:00.000Z",
            }),
          ),
        { concurrency: 32, discard: true },
      );
      yield* fs.writeFileString(
        path.join(rootInbox, "read.json"),
        JSON.stringify(Object.fromEntries(ids.map((id) => [id, true]))),
      );

      const report = yield* readAntigravityChildrenAtWork({
        profileDirectory: profile,
        rootSessionId: ROOT,
        toolCallIds: ["call_alive"],
      });
      const adopted = yield* readAntigravityDetachedChildrenAtWork({
        profileDirectory: profile,
        rootSessionId: ROOT,
      });
      expect({
        atWork: report.atWork,
        adopted: adopted.map((child) => child.nativeTaskId),
      }).toEqual({ atWork: ["call_alive"], adopted: ["call_alive"] });

      // Later polls open only new messages, and still see the child's report arrive and go.
      const openSpy = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const spy = vi.spyOn(NodeFS.promises, "open");
          NodeModule.syncBuiltinESMExports();
          return spy;
        }),
        (spy) =>
          Effect.sync(() => {
            spy.mockRestore();
            NodeModule.syncBuiltinESMExports();
          }),
      );
      const reportFile = path.join(rootInbox, "report.json");
      yield* fs.writeFileString(
        reportFile,
        JSON.stringify({ sender: CHILD, timestamp: "2026-12-08T16:40:00.000Z" }),
      );
      const poll = readAntigravityChildrenAtWork({
        profileDirectory: profile,
        rootSessionId: ROOT,
        toolCallIds: ["call_alive"],
      });
      expect((yield* poll).atWork).toEqual([]);
      const rootOpens = openSpy.mock.calls.filter(
        ([target]) =>
          path.basename(path.dirname(String(target))) === "messages" &&
          String(target).includes(ROOT) &&
          String(target).includes(path.basename(profile)),
      );
      expect(rootOpens).toHaveLength(1);
      yield* fs.remove(reportFile);
      expect((yield* poll).atWork).toEqual(["call_alive"]);
    }),
  );

  it.effect(
    "keeps tracking detached children and unread wakes past 256 inbox messages and 64 killed records",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-long-session-" });
        const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
        };

        yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
          conversationId: CHILD,
          subagentDescriptor: { typeName: "research", role: LAUNCH.role },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
          sender: ROOT,
          timestamp: "2026-12-08T16:35:29.000Z",
          content: LAUNCH.prompt,
          sourceMetadata: {
            tool: {
              conversationId: ROOT,
              toolCall: {
                id: "call_alive",
                name: "invoke_subagent",
                argumentsJson: JSON.stringify({ Role: LAUNCH.role, Prompt: LAUNCH.prompt }),
              },
            },
          },
        });
        const transcriptFile = path.join(
          profile,
          "antigravity-acp",
          "brain",
          CHILD,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        yield* fs.makeDirectory(path.dirname(transcriptFile), { recursive: true });
        yield* fs.writeFileString(
          transcriptFile,
          `${JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Audit complete.",
          })}\n`,
        );

        // 65 historical killed subagent records exceed the legacy 64-record ceiling.
        yield* Effect.forEach(
          Array.from({ length: 65 }, (_, index) => index),
          (index) => {
            const killedId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
            return writeJson([ROOT, ".system_generated", "subagents", `${killedId}.json`], {
              conversationId: killedId,
              subagentDescriptor: { typeName: "research", role: `Old ${index}` },
              state: "SUBAGENT_STATE_KILLED",
            });
          },
          { concurrency: 16 },
        );

        // 260 historical read root inbox messages exceed the legacy 256-message ceiling.
        const readReceipts: Record<string, boolean> = {};
        yield* Effect.forEach(
          Array.from({ length: 260 }, (_, index) => index),
          (index) => {
            const id = `msg-${index}`;
            readReceipts[id] = true;
            return writeJson([ROOT, ".system_generated", "messages", `${id}.json`], {
              id,
              sender: `${ROOT}/task-${index}`,
              priority: "MESSAGE_PRIORITY_LOW",
              timestamp: "2026-12-08T16:00:00.000Z",
            });
          },
          { concurrency: 16 },
        );
        yield* writeJson([ROOT, ".system_generated", "messages", "read.json"], readReceipts);

        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_alive"],
          }),
        ).toEqual({ atWork: ["call_alive"], parked: [], ended: [] });
        expect(
          yield* readAntigravityDetachedChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
          }),
        ).toEqual([
          {
            nativeTaskId: "call_alive",
            childSessionId: CHILD,
            title: LAUNCH.role,
            prompt: LAUNCH.prompt,
            parked: false,
          },
        ]);
        const transcript = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_alive",
          launch: { title: LAUNCH.role, prompt: LAUNCH.prompt },
          siblings: [],
        });
        expect(transcript.entries.map((entry) => entry.kind)).toEqual(["assistant_message"]);

        // An unread high-priority wake past 260 read messages still holds the turn open.
        yield* writeJson([ROOT, ".system_generated", "messages", "wake-high.json"], {
          id: "wake-high",
          sender: `${ROOT}/task-wake`,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-08T16:36:00.000Z",
        });
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT }),
        ).toBe(true);

        // Once the child reports and the wake is marked read, neither remains active.
        yield* writeJson([ROOT, ".system_generated", "messages", "child-report.json"], {
          id: "child-report",
          sender: CHILD,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-08T16:39:44.000Z",
          content: "Final report",
        });
        readReceipts["wake-high"] = true;
        readReceipts["child-report"] = true;
        yield* writeJson([ROOT, ".system_generated", "messages", "read.json"], readReceipts);

        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_alive"],
          }),
        ).toEqual({ atWork: [], parked: [], ended: [] });
        expect(
          yield* readAntigravityDetachedChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
          }),
        ).toEqual([]);
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT }),
        ).toBe(false);
      }),
  );

  it.effect(
    "detects unread high-priority inbox wakes and trailing waking SYSTEM_MESSAGE steps",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-pending-reply-" });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(
            profile,
            "antigravity-acp",
            "brain",
            ROOT,
            ".system_generated",
            ...segments,
          );
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const pending = (promptSentAt?: number) =>
          readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT, promptSentAt });

        // Empty profile or invalid session id fails closed.
        expect(yield* pending()).toBe(false);
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: "../escape" }),
        ).toBe(false);

        // Low-priority unread notices (e.g. cancelled task / server restart) do not wake the agent.
        yield* write(
          ["messages", "low-1.json"],
          JSON.stringify({ id: "low-1", priority: "MESSAGE_PRIORITY_LOW", sender: "system" }),
        );
        expect(yield* pending()).toBe(false);

        // An unread high-priority message indicates a queued wake.
        yield* write(
          ["messages", "high-1.json"],
          JSON.stringify({
            id: "high-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: `${ROOT}/task-1`,
          }),
        );
        expect(yield* pending()).toBe(true);

        // One the latest prompt left unread is not waiting; one queued since that prompt is.
        const queuedAt = "2026-12-04T12:23:29.839402Z";
        yield* write(
          ["messages", "high-1.json"],
          JSON.stringify({ id: "high-1", priority: "MESSAGE_PRIORITY_HIGH", timestamp: queuedAt }),
        );
        expect(yield* pending(Date.parse(queuedAt) + 1)).toBe(false);
        expect(yield* pending(Date.parse(queuedAt) - 1)).toBe(true);

        // Once marked read in read.json and followed by a completed PLANNER_RESPONSE, nothing is pending.
        yield* write(["messages", "read.json"], JSON.stringify({ "high-1": true }));
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // A trailing waking SYSTEM_MESSAGE (even past a >64 KiB prefix) means the reply is in flight.
        const filler = JSON.stringify({
          step_index: 0,
          type: "GENERIC",
          status: "DONE",
          content: "x".repeat(8_000),
        });
        yield* write(
          ["logs", "transcript.jsonl"],
          `${Array.from({ length: 12 }, () => filler).join("\n")}\n${JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_HIGH task-2 finished",
          })}\n`,
        );
        expect(yield* pending()).toBe(true);

        // A low-priority-only trailing SYSTEM_MESSAGE does not hold the turn open.
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({
            step_index: 3,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_LOW server restart notice",
          })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // Compaction writes a CHECKPOINT over the step the agent is about to answer.
        const result = { step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE" };
        const wake = { ...result, source: "SYSTEM", type: "SYSTEM_MESSAGE" };
        const checkpoint = { step_index: 5, source: "SYSTEM", type: "CHECKPOINT", status: "DONE" };
        for (const [steps, expected] of [
          [[{ ...wake, content: "x".repeat(70_000) }, checkpoint], true],
          [[result, checkpoint], true],
          [[{ ...result, status: "RUNNING" }, checkpoint], true],
          [[result], false],
          [[{ ...result, status: "CANCELED" }, checkpoint], false],
          [[{ ...result, type: "PLANNER_RESPONSE", content: "Done." }, checkpoint], false],
        ] as const) {
          yield* write(
            ["logs", "transcript.jsonl"],
            steps.map((step) => JSON.stringify(step)).join("\n"),
          );
          expect(yield* pending()).toBe(expected);
        }

        // Corrupt read.json fails closed rather than treating messages as unread.
        yield* write(["messages", "read.json"], "{not json");
        expect(yield* pending()).toBe(false);

        // Symlinked transcript fails closed.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-pending-outside-" });
        const external = path.join(outside, "transcript.jsonl");
        yield* fs.writeFileString(
          external,
          `${JSON.stringify({ step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", content: "priority=MESSAGE_PRIORITY_HIGH" })}\n`,
        );
        const transcriptPath = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        yield* fs.remove(transcriptPath);
        yield* fs.symlink(external, transcriptPath);
        expect(yield* pending()).toBe(false);
      }),
  );

  it("maps Antigravity child transcript steps into standard thinking, tool, user, assistant, and error entries", () => {
    const transcript = [
      // Step 0 launch envelope is skipped (already projected as the child thread prompt).
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-26T01:33:44Z",
        content:
          "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T01:33:44Z sender=root priority=MESSAGE_PRIORITY_HIGH content=Read README.md and fix the typo\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-26T01:33:45Z",
        thinking: "Inspect README.md first and check lines.",
        tool_calls: [
          { name: "read_file", args: { Path: '"/project/README.md"' } },
          {
            name: "edit_file",
            args: {
              Path: '"/project/README.md"',
              Target: '"teh"',
              Replacement: '"the"',
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: '"npm test"',
              Cwd: '"/project"',
              toolSummary: '"Run tests"',
            },
          },
          {
            name: "grep_search",
            args: { Query: '"marker"', SearchPath: '"/project/src"' },
          },
          {
            name: "search_web",
            args: { query: '"antigravity acp"' },
          },
          {
            name: "read_url_content",
            args: { Url: '"https://example.com/docs"' },
          },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:46Z",
        content:
          "Created At: 2026-11-26T02:33:46+01:00\nCompleted At: 2026-11-26T02:33:47+01:00\n1: teh readme",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:47Z",
        content: "Edited README.md",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        created_at: "2026-11-26T01:33:48Z",
        error: "Command exited with code 1",
        content:
          "Created At: 2026-11-26T02:33:48+01:00\nEncountered error in step execution: Command exited with code 1",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:49Z",
        content: "src/index.ts:10:marker",
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:50Z",
        content: "See https://example.com/acp",
      },
      // Step 7 intentionally omitted for read_url_content to verify live in_progress vs finalized interrupted.
      // Internal harness reminders are skipped; inter-agent [Message] updates become user_message.
      {
        step_index: 8,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 9,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-26T01:33:52Z",
        content:
          "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T01:33:52Z sender=root priority=MESSAGE_PRIORITY_HIGH content=Also check CHANGELOG.md\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 10,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        created_at: "2026-11-26T01:33:53Z",
        input_tokens: 2000,
        cache_read_tokens: 48000,
        content: "# Resuming from a compaction\nSubagent summary.",
      },
      {
        step_index: 11,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-26T01:33:55Z",
        input_tokens: 3000,
        cache_read_tokens: 500,
        content: "Fixed the typo in README.md and checked CHANGELOG.md.",
      },
      {
        step_index: 12,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "ERROR",
        error: "Transient warning",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const live = transcriptToSubagentEntries(transcript, {
      prompt: "Read README.md and fix the typo",
      finalize: false,
    });
    expect(live.map((entry) => entry.kind)).toEqual([
      "reasoning",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "user_message",
      "compaction",
      "assistant_message",
      "error",
    ]);

    const reasoning = live[0];
    expect(reasoning?.kind === "reasoning" && reasoning.text).toBe(
      "Inspect README.md first and check lines.",
    );
    const readTool = live[1];
    expect(readTool?.kind === "tool" && readTool.toolCall).toMatchObject({
      kind: "read",
      status: "completed",
      data: {
        locations: [{ path: "/project/README.md" }],
        rawOutput: "1: teh readme",
      },
    });
    const editTool = live[2];
    expect(editTool?.kind === "tool" && editTool.toolCall).toMatchObject({
      kind: "edit",
      status: "completed",
      data: {
        locations: [{ path: "/project/README.md" }],
        content: [{ type: "diff", path: "/project/README.md", oldText: "teh", newText: "the" }],
      },
    });
    const execTool = live[3];
    expect(execTool?.kind === "tool" && execTool.toolCall).toMatchObject({
      kind: "execute",
      status: "failed",
      command: "npm test",
      title: "Run tests",
      data: { rawOutput: "Command exited with code 1" },
    });
    const grepTool = live[4];
    expect(grepTool?.kind === "tool" && grepTool.toolCall).toMatchObject({
      kind: "search",
      status: "completed",
      data: {
        rawInput: { query: "marker", pattern: "marker", path: "/project/src" },
        locations: [{ path: "/project/src" }],
      },
    });
    const webSearchTool = live[5];
    expect(webSearchTool?.kind === "tool" && webSearchTool.toolCall).toMatchObject({
      kind: "search",
      title: "Web search",
      status: "completed",
    });
    const pendingFetchLive = live[6];
    expect(pendingFetchLive?.kind === "tool" && pendingFetchLive.toolCall.status).toBe(
      "inProgress",
    );
    const followUpUser = live[7];
    expect(followUpUser?.kind === "user_message" && followUpUser.text).toBe(
      "Also check CHANGELOG.md",
    );
    const compaction = live[8];
    expect(compaction).toMatchObject({
      kind: "compaction",
      status: "completed",
      summary: "# Resuming from a compaction\nSubagent summary.",
      beforeTokenCount: 50_000,
      afterTokenCount: 3_500,
    });
    const assistant = live[9];
    expect(assistant?.kind === "assistant_message" && assistant.text).toBe(
      "Fixed the typo in README.md and checked CHANGELOG.md.",
    );

    const finalized = transcriptToSubagentEntries(transcript, {
      prompt: "Read README.md and fix the typo",
      finalize: true,
    });
    const pendingFetchFinal = finalized[6];
    expect(pendingFetchFinal?.kind === "tool" && pendingFetchFinal.projectedStatus).toBe(
      "interrupted",
    );

    const checkpointMidToolTranscript = [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify("/project/a.ts") } }],
      },
      {
        step_index: 2,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        input_tokens: 1_200,
        cache_read_tokens: 8_800,
        content: "Mid-tool summary.",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "export const a = 1;",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const checkpointEntries = transcriptToSubagentEntries(checkpointMidToolTranscript, {
      prompt: "Read a.ts",
    });
    expect(checkpointEntries.map((entry) => entry.kind)).toEqual(["tool", "compaction"]);
    expect(checkpointEntries[0]?.kind === "tool" && checkpointEntries[0].toolCall).toMatchObject({
      kind: "read",
      status: "completed",
      data: { rawOutput: "export const a = 1;" },
    });
    expect(checkpointEntries[1]).toMatchObject({
      kind: "compaction",
      status: "completed",
      summary: "Mid-tool summary.",
      beforeTokenCount: 10_000,
    });

    // A leading CHECKPOINT on a truncated tail must not clear headCutOff for orphaned tool results.
    const truncatedTail = [
      {
        step_index: 20,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        input_tokens: 5_000,
        content: "Leading summary.",
      },
      {
        step_index: 21,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        error: "Orphaned tool result",
      },
      {
        step_index: 22,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        input_tokens: 1_000,
        content: "Resumed.",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const tailEntries = transcriptToSubagentEntries(truncatedTail, {
      prompt: "Unused",
      truncated: true,
    });
    expect(tailEntries.map((entry) => entry.kind)).toEqual(["compaction", "assistant_message"]);
    expect(tailEntries[0]).toMatchObject({
      kind: "compaction",
      summary: "Leading summary.",
      beforeTokenCount: 5_000,
      afterTokenCount: 1_000,
    });
  });

  it.effect(
    "incrementally reads root CHECKPOINT compactions from EOF, handles partial lines, settle, and fails closed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-ckpt-reader-" });
        const logsDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "logs",
        );
        yield* fs.makeDirectory(logsDir, { recursive: true });
        const transcriptPath = path.join(logsDir, "transcript.jsonl");
        const append = (text: string) =>
          Effect.sync(() => NodeFS.appendFileSync(transcriptPath, text, "utf8"));

        // Historical checkpoint before attach is never replayed.
        yield* append(
          `${JSON.stringify({
            step_index: 0,
            source: "SYSTEM",
            type: "CHECKPOINT",
            status: "DONE",
            input_tokens: 90_000,
            content: "Historical summary.",
          })}\n`,
        );
        const reader = createAntigravityNativeCompactionReader(profile);
        yield* reader.attach(ROOT);
        expect(yield* reader.read(ROOT)).toEqual([]);

        // Partial trailing line is buffered until the newline arrives.
        const step1 = JSON.stringify({
          step_index: 1,
          source: "SYSTEM",
          type: "CHECKPOINT",
          status: "DONE",
          created_at: "2026-12-20T10:00:00Z",
          input_tokens: 3_000,
          cache_read_tokens: 47_000,
          content: "Auto summary.",
        });
        yield* append(step1.slice(0, 40));
        expect(yield* reader.read(ROOT)).toEqual([]);
        yield* append(`${step1.slice(40)}\n`);
        expect(yield* reader.read(ROOT)).toMatchObject([
          {
            compactionId: "checkpoint:1",
            status: "completed",
            summary: "Auto summary.",
            beforeTokenCount: 50_000,
          },
        ]);

        // Next PLANNER_RESPONSE attaches afterTokenCount to the deferred checkpoint.
        yield* append(
          `${JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            input_tokens: 2_500,
            cache_read_tokens: 500,
            content: "Continuing.",
          })}\n`,
        );
        expect(yield* reader.read(ROOT)).toMatchObject([
          {
            compactionId: "checkpoint:1",
            status: "completed",
            summary: "Auto summary.",
            beforeTokenCount: 50_000,
            afterTokenCount: 3_000,
          },
        ]);

        // settle clears deferred tracking across turn boundaries.
        yield* append(
          `${JSON.stringify({
            step_index: 3,
            source: "SYSTEM",
            type: "CHECKPOINT",
            status: "DONE",
            input_tokens: 40_000,
            content: "Turn-end summary.",
          })}\n`,
        );
        expect(yield* reader.read(ROOT, { settle: true })).toMatchObject([
          {
            compactionId: "checkpoint:3",
            status: "completed",
            summary: "Turn-end summary.",
            beforeTokenCount: 40_000,
          },
        ]);
        yield* append(
          `${JSON.stringify({
            step_index: 4,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            input_tokens: 1_000,
            content: "Next turn.",
          })}\n`,
        );
        expect(yield* reader.read(ROOT)).toEqual([]);

        // Truncation fails closed.
        yield* fs.writeFileString(
          transcriptPath,
          `${JSON.stringify({
            step_index: 5,
            source: "SYSTEM",
            type: "CHECKPOINT",
            status: "DONE",
            input_tokens: 10_000,
            content: "After truncate.",
          })}\n`,
        );
        expect(yield* reader.read(ROOT)).toEqual([]);

        // Inode replacement fails closed.
        const readerInode = createAntigravityNativeCompactionReader(profile);
        yield* readerInode.attach(ROOT);
        const replacement = path.join(logsDir, "transcript.replacement.jsonl");
        yield* fs.writeFileString(
          replacement,
          `${JSON.stringify({
            step_index: 6,
            source: "SYSTEM",
            type: "CHECKPOINT",
            status: "DONE",
            input_tokens: 20_000,
            content: "After rename.",
          })}\n`,
        );
        yield* fs.rename(replacement, transcriptPath);
        expect(yield* readerInode.read(ROOT)).toEqual([]);

        // Symlink replacement fails closed.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-ckpt-outside-" });
        const external = path.join(outside, "transcript.jsonl");
        yield* fs.writeFileString(
          external,
          `${JSON.stringify({
            step_index: 7,
            source: "SYSTEM",
            type: "CHECKPOINT",
            status: "DONE",
            input_tokens: 30_000,
            content: "Outside.",
          })}\n`,
        );
        const readerSymlink = createAntigravityNativeCompactionReader(profile);
        yield* readerSymlink.attach(ROOT);
        yield* fs.remove(transcriptPath);
        yield* fs.symlink(external, transcriptPath);
        expect(yield* readerSymlink.read(ROOT)).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("does not project a swarm worker's opening board wake and assignment as follow-up user messages", () => {
    const brief = "Assigned slice: files 1-10. Fix the lint errors.";
    const transcript = [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-15T03:14:10Z",
        content:
          "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T03:14:10Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #1\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 1,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-15T03:14:10Z",
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T03:14:10Z sender=${ROOT} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #1 for @worker-1):\n\n${brief}\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-15T03:14:11Z",
        content: "Done.",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const entries = transcriptToSubagentEntries(transcript, { prompt: brief, finalize: true });
    expect(entries.filter((entry) => entry.kind === "user_message")).toEqual([]);
  });

  it("skips a swarm worker's assignment that orders the task before the brief", () => {
    const brief = "Do not read or modify any files.";
    const task = "Reply ONE.";
    const envelope = (sender: string, body: string) =>
      `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T04:02:35Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}\n</SYSTEM_MESSAGE>`;
    const transcript = [
      {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: envelope("system", "[swarm] new board message #1"),
      },
      {
        step_index: 1,
        type: "SYSTEM_MESSAGE",
        content: envelope(
          ROOT,
          `You have just started. Your assignment (recorded on the board as #1 for @worker-1):\n\nAssigned slice: ${task}\n\n${brief}`,
        ),
      },
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "ONE" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const [launch] =
      antigravitySubagentLaunches({ action: "add", brief, tasks: [task, "Reply TWO."] }) ?? [];
    const entries = transcriptToSubagentEntries(transcript, {
      prompt: launch?.prompt ?? "",
      finalize: true,
    });
    expect(entries.map((entry) => entry.kind)).toEqual(["assistant_message"]);
  });

  it("skips a launch envelope whose long prompt the runtime truncated in the middle", () => {
    const prompt = Array.from(
      { length: 9 },
      (_, index) => `Paragraph ${index + 1}: ${"Check the build output carefully. ".repeat(15)}`,
    ).join("\n\n");
    const envelope = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-19T10:00:00Z sender=${ROOT} priority=MESSAGE_PRIORITY_HIGH content=${prompt}\n</SYSTEM_MESSAGE>`;
    // agy keeps about 4 KB of a long step's content and marks the cut middle.
    const head = envelope.slice(0, 2_000);
    const tail = envelope.slice(-2_000);
    const truncatedContent = `${head}\n<truncated ${envelope.length - 4_000} bytes>\n${tail}`;
    const transcript = [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: truncatedContent,
        truncated_fields: ["content"],
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Done.",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const entries = transcriptToSubagentEntries(transcript, { prompt, finalize: true });
    expect(entries.map((entry) => entry.kind)).toEqual(["assistant_message"]);
  });

  it.effect(
    "reads detached agy 1.5 and direct childSessionId transcripts via readAntigravitySubagentTranscript",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-transcript-" });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };

        yield* write(
          [ROOT, ".system_generated", "subagents", `${CHILD}.json`],
          JSON.stringify({ conversationId: CHILD, subagentDescriptor: { role: "Researcher" } }),
        );
        yield* write(
          [CHILD, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Check package.json",
            sourceMetadata: {
              tool: {
                toolCall: {
                  id: "call_sub_1",
                  name: "invoke_subagent",
                  argumentsJson: JSON.stringify({
                    Role: "Researcher",
                    Prompt: "Check package.json",
                  }),
                },
              },
            },
          }),
        );
        yield* write(
          [CHILD, ".system_generated", "logs", "transcript.jsonl"],
          [
            {
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "Check package.json",
            },
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              thinking: "Reading package.json now.",
              tool_calls: [{ name: "read_file", args: { Path: '"/project/package.json"' } }],
            },
            { step_index: 2, type: "GENERIC", status: "DONE", content: '{"name":"demo"}' },
            {
              step_index: 3,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "Package name is demo.",
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n") + "\n",
        );

        const { entries: detached } = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_sub_1",
          launch: { title: "Researcher", prompt: "Check package.json" },
          siblings: [],
          finalize: false,
        });
        expect(detached.map((entry) => entry.kind)).toEqual([
          "reasoning",
          "tool",
          "assistant_message",
        ]);
        // A lone child's ids and key already name it, so a sibling appearing later renames nothing.
        expect(detached.every((entry) => entry.childKey === CHILD)).toBe(true);
        expect(detached.every((entry) => entry.itemId.startsWith(`${CHILD}:`))).toBe(true);

        // Direct childSessionId fallback works even when no subagents/ inbox record exists (e.g. swarm worker).
        const { entries: direct } = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_swarm_unknown",
          childSessionId: CHILD,
          launch: { title: "@worker", prompt: "Check package.json" },
          siblings: [],
          finalize: true,
        });
        expect(direct.map((entry) => entry.kind)).toEqual([
          "reasoning",
          "tool",
          "assistant_message",
        ]);

        // A failed result is an error only when the transcript's head was not cut off before it.
        const tail = [
          { step_index: 2, type: "GENERIC", status: "ERROR", error: "Command exited with code 1" },
          { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Tests fail." },
        ];
        const cutOffPlanner = {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          thinking: "x".repeat(300_000),
          tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"' } }],
        };
        for (const [steps, kinds] of [
          [tail, ["error", "assistant_message"]],
          [[cutOffPlanner, ...tail], ["assistant_message"]],
        ] as const) {
          yield* write(
            [CHILD, ".system_generated", "logs", "transcript.jsonl"],
            steps.map((line) => JSON.stringify(line)).join("\n") + "\n",
          );
          const { entries } = yield* readAntigravitySubagentTranscript({
            profileDirectory: profile,
            rootSessionId: ROOT,
            nativeTaskId: "call_sub_1",
            launch: { title: "Researcher", prompt: "Check package.json" },
            siblings: [],
          });
          expect(entries.map((entry) => entry.kind)).toEqual(kinds);
        }
      }),
  );

  it.effect(
    "counts a detached child a stop notice ended as no longer at work, whatever its last step",
    () =>
      Effect.gen(function* () {
        for (const stopped of STOPPED_CASES) {
          const profile = yield* detachedChildProfile({
            lastStep: stopped.lastStep,
            childMessages: stopped.childMessages ?? [],
            unread: stopped.unread ?? [],
            parentMessages: [stopNotice(stopped.reason)],
          });
          expect(yield* childAtWork(profile), stopped.name).toEqual(STOPPED);
        }
      }),
  );

  it.effect("does not wait on a canceled swarm worker still marked working after restart", () =>
    Effect.gen(function* () {
      const canceled = {
        swarm: true,
        lastStep: {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "CANCELED",
          created_at: BEFORE_STOP,
        },
      };
      const unconfirmed = yield* detachedChildProfile(canceled);
      expect(yield* childAtWork(unconfirmed)).toEqual(AT_WORK);

      const stopped = { ...canceled, parentMessages: [stopNotice("server restart")] };
      const stale = yield* detachedChildProfile(stopped);
      expect(yield* childAtWork(stale)).toEqual(STOPPED);

      const woken = yield* detachedChildProfile({
        ...stopped,
        childMessages: [{ ...taskWake, timestamp: "2026-12-06T23:15:02Z" }],
      });
      expect(yield* childAtWork(woken)).toEqual(AT_WORK);
    }),
  );

  // regression: #66830. Members as agy 1.6.4 writes them after `swarm(action="model")` and `kill`.
  it.effect("names the model a swarm worker was switched to before it replies again", () =>
    Effect.gen(function* () {
      const switched = {
        desired_model: "gemini-3.8-flash-medium",
        applied_model: "gemini-3.8-flash-medium",
        model: "gemini-3.8-flash-medium",
      };
      for (const swarmMember of [
        { ...switched, desired_state: "RUNNING", wake_mode: "mentions" },
        { ...switched, desired_state: "KILLED", phase: "KILLED", killed: true },
      ]) {
        const profile = yield* detachedChildProfile({
          swarm: true,
          swarmMember,
          lastStep: {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: BEFORE_STOP,
            content: "done",
            model: "gemini-4-neon-high",
          },
        });
        const transcript = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_child",
          childSessionId: CHILD,
          launch: { title: "@monitor", prompt: launchStep.content },
          siblings: [],
        });
        expect(transcript.model).toBe("gemini-3.8-flash-medium");
      }
    }),
  );

  it.effect("keeps a detached child the parent revived after the stop notice at work", () =>
    Effect.gen(function* () {
      const revived = yield* detachedChildProfile({
        lastStep: {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: BEFORE_STOP,
        },
        childMessages: [
          {
            id: "revive",
            sender: ROOT,
            recipient: CHILD,
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp: "2026-12-06T23:15:02.004Z",
            content: "Pick the task up again.",
          },
        ],
        parentMessages: [stopNotice("user force cancellation")],
      });
      expect(yield* childAtWork(revived)).toEqual(AT_WORK);
    }),
  );

  it.effect(
    "keeps a coordinator that sent an interim status at work while its own subagent still runs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const grandchild = "6bed82cd-b742-4d7b-9bfd-128918c4aa93";
        // Shapes as agy 1.5.30 writes them (e.g. /teamwork): the coordinator posts a progress
        // update to the root, then waits on a Worker it launched, which is still running a command.
        const profile = yield* detachedChildProfile({
          lastStep: {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-06T23:14:00Z",
            content: "Waiting for the Worker subagent to report.",
          },
          parentMessages: [
            {
              id: "status",
              recipient: ROOT,
              sender: CHILD,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-06T23:13:59.665Z",
              content: "STATUS: coordinator started, worker running",
              sourceMetadata: {
                tool: {
                  conversationId: CHILD,
                  toolCall: { id: "call_status", name: "send_message" },
                },
              },
            },
          ],
        });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        yield* write(
          [CHILD, ".system_generated", "subagents", `${grandchild}.json`],
          JSON.stringify({
            conversationId: grandchild,
            subagentDescriptor: { typeName: "self", role: "Worker" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
        );
        yield* write(
          [grandchild, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            id: "launch",
            sender: CHILD,
            recipient: grandchild,
            timestamp: "2026-12-06T23:13:58Z",
            content: "Run `sleep 150` and report back.",
            sourceMetadata: {
              tool: {
                conversationId: CHILD,
                toolCall: { id: "call_worker", name: "invoke_subagent" },
              },
            },
          }),
        );
        yield* write(
          [grandchild, ".system_generated", "logs", "transcript.jsonl"],
          [
            {
              step_index: 1,
              source: "MODEL",
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: "2026-12-06T23:13:58Z",
              tool_calls: [{ name: "run_command", args: { CommandLine: '"sleep 150"' } }],
            },
            {
              step_index: 2,
              source: "MODEL",
              type: "GENERIC",
              status: "RUNNING",
              created_at: "2026-12-06T23:13:58Z",
              content: `Tool is running as a background task with task id: ${grandchild}/task-2`,
            },
          ]
            .map((step) => `${JSON.stringify(step)}\n`)
            .join(""),
        );
        expect(yield* childAtWork(profile)).toEqual(AT_WORK);
        // Once the Worker reports to the coordinator, the coordinator's earlier status is final.
        yield* write(
          [CHILD, ".system_generated", "messages", "worker-report.json"],
          JSON.stringify({
            id: "worker-report",
            sender: grandchild,
            recipient: CHILD,
            timestamp: "2026-12-06T23:16:30Z",
            content: "Done.",
          }),
        );
        expect(yield* childAtWork(profile)).toEqual([[], []]);
      }),
  );

  it.effect(
    "keeps a coordinator at work while a grandchild the root woke directly after its idle notice still runs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const grandchild = "7c1e93de-c853-4e8c-8c0f-239a29e5bb04";
        // /teamwork interview: the Interviewer asks the root directly and goes idle (agy reports
        // that to the coordinator), then the root answers the Interviewer with send_message.
        const profile = yield* detachedChildProfile({
          lastStep: {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-06T23:14:00Z",
            content: "Waiting for the Interviewer.",
          },
          parentMessages: [
            {
              id: "status",
              recipient: ROOT,
              sender: CHILD,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-06T23:13:59.665Z",
              content: "STATUS: interview started",
              sourceMetadata: {
                tool: {
                  conversationId: CHILD,
                  toolCall: { id: "call_status", name: "send_message" },
                },
              },
            },
          ],
        });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const idleNotice = (id: string, timestamp: string) =>
          write(
            [CHILD, ".system_generated", "messages", `${id}.json`],
            JSON.stringify({
              id,
              sender: "system",
              recipient: CHILD,
              timestamp,
              content: "Subagent Interviewer has gone idle.",
              sourceMetadata: { conversationId: grandchild, rootConversationId: ROOT },
            }),
          );
        yield* write(
          [CHILD, ".system_generated", "subagents", `${grandchild}.json`],
          JSON.stringify({
            conversationId: grandchild,
            subagentDescriptor: { typeName: "self", role: "Interviewer" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
        );
        yield* write(
          [grandchild, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            id: "launch",
            sender: CHILD,
            recipient: grandchild,
            timestamp: "2026-12-06T23:13:58Z",
            content: "Interview the user through the root agent.",
            sourceMetadata: {
              tool: {
                conversationId: CHILD,
                toolCall: { id: "call_interviewer", name: "invoke_subagent" },
              },
            },
          }),
        );
        yield* idleNotice("interviewer-idle", "2026-12-06T23:15:00Z");
        yield* write(
          [grandchild, ".system_generated", "messages", "answers.json"],
          JSON.stringify({
            id: "answers",
            sender: ROOT,
            recipient: grandchild,
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp: "2026-12-06T23:16:00Z",
            content: "Answers: 1) yes 2) no",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_answers", name: "send_message" },
              },
              rootConversationId: ROOT,
            },
          }),
        );
        expect(yield* childAtWork(profile)).toEqual(AT_WORK);
        // The Interviewer's next idle notice settles the tree again.
        yield* idleNotice("interviewer-idle-2", "2026-12-06T23:17:00Z");
        expect(yield* childAtWork(profile)).toEqual(STOPPED);
      }),
  );

  it.effect(
    "reports active swarm worker transcript progress and open tools, ignoring parked, killed, and coordinator members",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-swarm-activity-" });
        const workerOne = "11111111-1111-4000-8000-111111111111";
        const workerTwo = "22222222-2222-4000-8000-222222222222";
        const brainFile = (segments: ReadonlyArray<string>) =>
          path.join(profile, "antigravity-acp", "brain", ...segments);
        const writeFile = (segments: ReadonlyArray<string>, body: string) => {
          const file = brainFile(segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const writeMembers = (members: Record<string, unknown>) =>
          writeFile(
            [ROOT, ".system_generated", "swarm", "members.json"],
            JSON.stringify({ title: "Swarm", members }),
          );
        const writeTranscript = (convId: string, steps: ReadonlyArray<Record<string, unknown>>) =>
          writeFile(
            [convId, ".system_generated", "logs", "transcript.jsonl"],
            `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
          );
        const agentStartedAt = Date.parse("2026-12-06T05:00:00Z");
        const plannedAt = "2026-12-06T05:10:00Z";
        const activity = (rootSessionId = ROOT) =>
          readAntigravityPromptBackgroundActivity({
            profileDirectory: profile,
            rootSessionId,
            agentStartedAt,
          });

        // Missing roster or invalid session id fails closed.
        expect(yield* activity()).toBeUndefined();
        expect(yield* activity("../escape")).toBeUndefined();

        // Coordinator, self conversation_id, parked, killed, and stopped members do not count as working.
        yield* writeMembers({
          coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "working" },
          selfImpostor: { conversation_id: ROOT, role: "worker", wake_mode: "working" },
          parkedMentions: {
            conversation_id: workerOne,
            role: "worker",
            desired_state: "RUNNING",
            phase: "RUNNING",
            wake_mode: "mentions",
          },
          parkedAnything: {
            conversation_id: workerTwo,
            role: "worker",
            desired_state: "RUNNING",
            phase: "RUNNING",
            wake_mode: "anything",
          },
          killedFlag: {
            conversation_id: "33333333-3333-4000-8000-333333333333",
            role: "worker",
            killed: true,
            wake_mode: "working",
          },
          killedPhase: {
            conversation_id: "44444444-4444-4000-8000-444444444444",
            role: "worker",
            desired_state: "KILLED",
            phase: "KILLED",
            wake_mode: "working",
          },
          stopped: {
            conversation_id: "55555555-5555-4000-8000-555555555555",
            role: "worker",
            desired_state: "STOPPED",
            phase: "STOPPED",
            wake_mode: "working",
          },
        });
        expect(yield* activity()).toBeUndefined();

        // A working worker without a transcript yet reports a deterministic baseline token.
        yield* writeMembers({
          coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
          worker: {
            conversation_id: workerOne,
            role: "worker",
            desired_state: "RUNNING",
            phase: "RUNNING",
            wake_mode: "working",
          },
        });
        const initial = yield* activity();
        expect(initial).toEqual({
          holdsDeadline: false,
          progressTokens: [`${workerOne}:0:-1`],
        });

        // A worker marked SUBAGENT_STATE_KILLED in subagents/ is excluded even if members.json lags.
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${workerOne}.json`],
          JSON.stringify({ conversationId: workerOne, state: "SUBAGENT_STATE_KILLED" }),
        );
        expect(yield* activity()).toBeUndefined();

        // Mark worker alive again and verify transcript growth updates progressToken.
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${workerOne}.json`],
          JSON.stringify({ conversationId: workerOne, state: "SUBAGENT_STATE_ALIVE" }),
        );
        yield* writeTranscript(workerOne, [
          { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Investigating" },
        ]);
        const afterStep0 = yield* activity();
        expect(afterStep0?.holdsDeadline).toBe(false);
        expect(afterStep0?.progressTokens).not.toEqual(initial?.progressTokens);

        // Single open tool call sets holdsDeadline: true.
        yield* writeTranscript(workerOne, [
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [{ name: "run_command", args: { CommandLine: '"vp test"' } }],
          },
        ]);
        const withOpenTool = yield* activity();
        expect(withOpenTool?.holdsDeadline).toBe(true);
        expect(withOpenTool?.progressTokens).not.toEqual(afterStep0?.progressTokens);

        // Parallel [read_file, run_command] with one GENERIC DONE still has run_command open.
        yield* writeTranscript(workerOne, [
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/a.ts"' } },
              { name: "run_command", args: { CommandLine: '"vp test"' } },
            ],
          },
          { step_index: 3, type: "GENERIC", status: "DONE", content: "file contents" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(true);

        // A RUNNING tool result step also holds the deadline.
        yield* writeTranscript(workerOne, [
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [{ name: "run_command", args: { CommandLine: '"vp test"' } }],
          },
          { step_index: 3, type: "GENERIC", status: "RUNNING", content: "running..." },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(true);

        // Completed tool calls and swarm_wait do not hold the deadline indefinitely.
        yield* writeTranscript(workerOne, [
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [
              { name: "post_message", args: { text: '"@coordinator done"' } },
              { name: "swarm_wait", args: { since: 5 } },
            ],
          },
          { step_index: 3, type: "GENERIC", status: "DONE", content: "posted #6" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(false);

        // A running swarm_wait result pairs with the swarm_wait call and does not hold.
        yield* writeTranscript(workerOne, [
          {
            step_index: 4,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [{ name: "swarm_wait", args: { since: 6 } }],
          },
          { step_index: 5, type: "GENERIC", status: "RUNNING" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(false);

        // A running result whose planner is beyond the read tail is not known to be an open tool.
        yield* writeTranscript(workerOne, [
          {
            step_index: 4,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            content: "x".repeat(300 * 1024),
            tool_calls: [{ name: "swarm_wait", args: { since: 6 } }],
          },
          { step_index: 5, type: "GENERIC", status: "RUNNING" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(false);

        // A finished swarm_wait does not stand in for the run_command still open beside it.
        yield* writeTranscript(workerOne, [
          {
            step_index: 6,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [
              { name: "swarm_wait", args: { since: 6 } },
              { name: "run_command", args: { CommandLine: '"vp test"' } },
            ],
          },
          { step_index: 7, type: "GENERIC", status: "DONE", content: "board quiet" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(true);

        // regression: #45844 a worker parked on a backgrounded render, as agy 1.5.20 records it.
        const taskId = `${workerOne}/task-9`;
        const render = (createdAt: string) => [
          {
            step_index: 8,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [
              { name: "run_command", args: { CommandLine: '"blender -b scene.blend"' } },
            ],
          },
          {
            step_index: 9,
            type: "RUN_COMMAND",
            status: "RUNNING",
            created_at: createdAt,
            content: `Created At: ${createdAt}\nTool is running as a background task with task id: ${taskId}\nTask Description: blender -b scene.blend`,
          },
          {
            step_index: 10,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            content: `Rendering as ${taskId}.`,
            tool_calls: [{ name: "swarm_wait", args: { since: 7 } }],
          },
        ];
        const parked = (wakeMode: string) =>
          writeMembers({
            coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
            worker: {
              conversation_id: workerOne,
              role: "worker",
              desired_state: "RUNNING",
              phase: "RUNNING",
              wake_mode: wakeMode,
            },
          });
        yield* parked("mentions");
        yield* writeTranscript(workerOne, render("2026-12-06T05:13:40Z"));
        expect(yield* activity()).toEqual({ holdsDeadline: true, progressTokens: [] });

        // A finish notice from the task itself, or a manage_task cancel result, ends the task.
        const notice = (sender: string, body: string) => ({
          step_index: 11,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n\n[Message] timestamp=2026-12-06T06:00:00Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}`,
        });
        const finished = `Task id "${taskId}" finished with result:\n\nThe command exited with code 0.`;
        const afterCall = (name: string, content: string) => [
          {
            step_index: 11,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [{ name, args: {} }],
          },
          { step_index: 12, type: "GENERIC", status: "DONE", content },
        ];
        const cancelled = `Created At: 2026-12-06T06:00:00Z\nCompleted At: 2026-12-06T06:00:00Z\nTask "${taskId}" cancelled.`;
        yield* writeTranscript(workerOne, [
          ...render("2026-12-06T05:13:40Z"),
          notice(taskId, finished),
        ]);
        expect(yield* activity()).toBeUndefined();
        yield* writeTranscript(workerOne, [
          ...render("2026-12-06T05:13:40Z"),
          ...afterCall("manage_task", cancelled),
        ]);
        expect(yield* activity()).toBeUndefined();

        // The same text quoted by another task's notice or by other tool output ends nothing.
        for (const quoted of [
          [
            notice(
              `${workerTwo}/task-1`,
              `Task id "${workerTwo}/task-1" finished with result:\n[Message] sender=${taskId} content=${finished}`,
            ),
          ],
          afterCall("view_file", `Task "${taskId}" cancelled.`),
          [
            {
              step_index: 11,
              type: "VIEW_FILE",
              status: "DONE",
              content: notice(taskId, finished).content,
            },
          ],
        ]) {
          yield* writeTranscript(workerOne, [...render("2026-12-06T05:13:40Z"), ...quoted]);
          expect((yield* activity())?.holdsDeadline).toBe(true);
        }

        // A parked worker's run_command still running holds, even without a background task id.
        yield* writeTranscript(workerOne, [
          ...render("2026-12-06T05:13:40Z").slice(0, 1),
          { step_index: 9, type: "GENERIC", status: "RUNNING", content: "rendering..." },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(true);

        // A task or call from before the current agent process died with that process.
        yield* writeTranscript(workerOne, render("2026-12-06T04:59:00Z"));
        expect(yield* activity()).toBeUndefined();
        yield* parked("working");
        yield* writeTranscript(workerOne, [
          { ...render("2026-12-06T04:59:00Z")[0], created_at: "2026-12-06T04:59:00Z" },
          { step_index: 9, type: "RUN_COMMAND", status: "RUNNING", content: "rendering..." },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(false);
      }),
  );

  it.effect(
    "shares one detached lookup across a batch while preserving swarm grouping and ambiguity checks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-batch-" });
        const write = (conversation: string, relative: string, content: string) =>
          Effect.gen(function* () {
            const target = path.join(
              profile,
              "antigravity-acp",
              "brain",
              conversation,
              ".system_generated",
              relative,
            );
            yield* fs.makeDirectory(path.dirname(target), { recursive: true });
            yield* fs.writeFileString(target, content);
          });
        const setupChild = (
          childId: string,
          callId: string,
          toolName: "invoke_subagent" | "swarm",
          role?: string,
          descriptor = JSON.stringify({
            conversationId: childId,
            ...(role === undefined ? {} : { subagentDescriptor: { role } }),
          }),
        ) =>
          Effect.all([
            write(ROOT, `subagents/${childId}.json`, descriptor),
            write(
              childId,
              "messages/0.json",
              JSON.stringify({
                sender: ROOT,
                sourceMetadata: { tool: { toolCall: { id: callId, name: toolName } } },
              }),
            ),
            write(
              childId,
              "logs/transcript.jsonl",
              `${JSON.stringify({
                step_index: 0,
                type: "PLANNER_RESPONSE",
                status: "DONE",
                content: `Reply from ${childId}`,
              })}\n`,
            ),
          ]);

        yield* setupChild("11111111-1111-4111-8111-000000000001", "call_swarm", "swarm", "@w-1");
        yield* setupChild("11111111-1111-4111-8111-000000000002", "call_swarm", "swarm", "@w-2");
        yield* setupChild("11111111-1111-4111-8111-000000000003", "call_ok", "invoke_subagent");
        yield* setupChild("11111111-1111-4111-8111-000000000004", "call_dup", "invoke_subagent");
        yield* setupChild("11111111-1111-4111-8111-000000000005", "call_dup", "invoke_subagent");
        yield* setupChild(
          "11111111-1111-4111-8111-000000000006",
          "call_bad",
          "invoke_subagent",
          undefined,
          "{not-json",
        );

        const batch = makeAntigravitySubagentTranscriptBatch();
        const base = {
          profileDirectory: profile,
          rootSessionId: ROOT,
          childSessionId: null,
          launch: { title: "Worker", prompt: "Work" },
          siblings: [],
          finalize: true,
        };
        const openSpy = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const spy = vi.spyOn(NodeFS.promises, "open");
            NodeModule.syncBuiltinESMExports();
            return spy;
          }),
          (spy) =>
            Effect.sync(() => {
              spy.mockRestore();
              NodeModule.syncBuiltinESMExports();
            }),
        );

        const swarm = yield* batch({ ...base, nativeTaskId: "call_swarm" });
        const ok = yield* batch({ ...base, nativeTaskId: "call_ok" });
        const dup = yield* batch({ ...base, nativeTaskId: "call_dup" });
        const bad = yield* batch({ ...base, nativeTaskId: "call_bad" });

        const profileName = path.basename(profile);
        const inboxOpens = openSpy.mock.calls.filter(([target]) => {
          const file = String(target);
          return file.includes(profileName) && path.basename(path.dirname(file)) === "messages";
        }).length;
        expect(inboxOpens).toBe(6);

        expect(swarm.entries.map((entry) => entry.childKey)).toEqual([
          "11111111-1111-4111-8111-000000000001",
          "11111111-1111-4111-8111-000000000002",
        ]);
        expect(ok.entries.map((entry) => entry.childKey)).toEqual([
          "11111111-1111-4111-8111-000000000003",
        ]);
        expect(dup.entries).toEqual([]);
        expect(bad.entries).toEqual([]);

        // A sibling's message can be half written for a moment; only the read that meets it misses.
        const sibling = "11111111-1111-4111-8111-000000000006";
        const retried = makeAntigravitySubagentTranscriptBatch();
        yield* write(sibling, "messages/1.json", '{"sender":');
        expect((yield* retried({ ...base, nativeTaskId: "call_ok" })).entries).toEqual([]);
        yield* write(sibling, "messages/1.json", JSON.stringify({ sender: "peer" }));
        expect((yield* retried({ ...base, nativeTaskId: "call_ok" })).entries).toHaveLength(1);
      }),
  );
});
