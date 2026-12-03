import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import {
  JARVIS_THREAD_TAG,
  JarvisCard,
  JarvisDay,
  JarvisError,
  JarvisToday,
  isJarvisThread,
  jarvisDayOf,
  jarvisDayTag,
  type JarvisErrorReason,
} from "./index.ts";
import { EnvironmentId, ScheduledTaskId, ThreadId } from "./baseSchemas.ts";
import {
  ServerSettings,
  ServerSettingsPatch,
  requiredScopesForServerSettingsPatch,
} from "./settings.ts";

const retryPipeline = {
  id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  threadId: "thread-123",
  kind: "retry-pipeline",
  title: "Retry pipeline 4567 of group/app",
  source: "group/app!51",
  ask: "Retry failed pipeline 4567 on feature-x of group/app (!51): https://gitlab.example.com/group/app/-/pipelines/4567",
  context: null,
  options: [],
  effectText:
    "glab api --hostname gitlab.example.com --method POST projects/group%2Fapp/pipelines/4567/retry",
  effectHash: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  state: "proposed" as const,
  reason: "I'd retry it; the failure is the flaky job again.",
  proposedAt: "2026-12-01T08:02:11.120Z",
  decidedAt: null,
  settledAt: null,
  expiresAt: "2026-12-01T20:02:11.120Z",
  outcome: null,
};

const reviewReply = {
  id: "0193a1b2-c3d4-7e5f-8a9b-1c2d3e4f5a6b",
  threadId: "thread-123",
  kind: "review-reply",
  title: "Reply on group/project!46852",
  source: "group/project!46852",
  ask: "Posts this reply as you in the review thread on group/project!46852. Nothing else changes.",
  context: {
    author: "reviewer-a",
    location: "src/config/remote.ts:42",
    at: "2026-12-01T07:51:03.000Z",
    text: "Should this fall back to the bundled value when the fetch fails?",
  },
  options: [],
  effectText:
    "Yes. It falls back to the bundled value and logs once; the test covers the failed fetch.",
  effectHash: "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae",
  state: "succeeded" as const,
  reason: "I'd post this. It answers the question and points at the test.",
  proposedAt: "2026-12-01T08:05:40.000Z",
  decidedAt: "2026-12-01T09:14:02.310Z",
  settledAt: "2026-12-01T09:14:03.020Z",
  expiresAt: "2026-12-01T20:05:40.000Z",
  outcome: {
    status: "succeeded" as const,
    detail: null,
    receiptUrl: "https://gitlab.example.com/group/project/-/merge_requests/46852#note_998877",
  },
};

const sessionReply = {
  id: "0193a1b2-c3d4-7e5f-8a9b-2d3e4f5a6b7c",
  threadId: "thread-123",
  kind: "reply",
  title: "Answer api-session",
  source: "api-session · app-repo",
  ask: "Types this answer into api-session and submits it.",
  context: {
    author: "Claude Code",
    location: null,
    at: "2026-12-01T09:08:00.000Z",
    text: "Which bundle should the remote config load first?",
  },
  options: [
    { label: "Bundled first", description: null, suggested: true },
    { label: "Remote first", description: null, suggested: false },
  ],
  effectText: "tmux send-keys -t %12 -l 'Bundled first' ; Enter",
  effectHash: "fcde2b2edba56bf408601fb721fe9b5c338d10ee429ea04fae5511b68fbf8fb9",
  state: "proposed" as const,
  reason: "I'd keep the bundled value first; it is what ships today.",
  proposedAt: "2026-12-01T09:08:30.000Z",
  decidedAt: null,
  settledAt: null,
  expiresAt: null,
  outcome: null,
};

const decodeCard = Schema.decodeUnknownEffect(Schema.fromJsonString(JarvisCard));
const decodeDay = Schema.decodeUnknownEffect(JarvisDay);
const decodeSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);

it.effect.each([
  { name: "retry pipeline", card: retryPipeline },
  { name: "review reply", card: reviewReply },
  { name: "session reply with ordered options", card: sessionReply },
  {
    name: "untrimmed Unicode and multiline strings with an unrecognized display kind",
    card: {
      ...retryPipeline,
      kind: "future-kind",
      title: "  Révision · café  ",
      ask: "\tPost the reply.\n",
      effectText: "  First line\n\tSecond line\n",
    },
  },
  { name: "empty display strings", card: { ...retryPipeline, title: "", ask: "", effectText: "" } },
  { name: "a zero-filled hash", card: { ...retryPipeline, effectHash: "0".repeat(64) } },
  { name: "an all-letter hash", card: { ...retryPipeline, effectHash: "f".repeat(64) } },
])("decodes $name verbatim", ({ card }) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* decodeCard(JSON.stringify(card)), card);
  }),
);

it.effect.each([
  { name: "empty", hash: "" },
  { name: "one character too short", hash: retryPipeline.effectHash.slice(1) },
  { name: "one character too long", hash: `${retryPipeline.effectHash}0` },
  { name: "uppercase", hash: retryPipeline.effectHash.toUpperCase() },
  { name: "non-hex at the right length", hash: `g${retryPipeline.effectHash.slice(1)}` },
  { name: "non-hex in the last position", hash: `${retryPipeline.effectHash.slice(0, -1)}g` },
  { name: "padded", hash: ` ${retryPipeline.effectHash}` },
  { name: "followed by a line break", hash: `${retryPipeline.effectHash}\n` },
  { name: "missing", hash: undefined },
  { name: "null", hash: null },
  { name: "a number", hash: 0 },
])("rejects an effect hash that is $name", ({ hash }) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      decodeCard(JSON.stringify({ ...retryPipeline, effectHash: hash })),
    );
    assert.strictEqual(Exit.isFailure(result), true);
  }),
);

it.effect.each([
  { name: "missing title", fields: { title: undefined } },
  { name: "non-string title", fields: { title: 0 } },
  { name: "missing ask", fields: { ask: undefined } },
  { name: "non-string ask", fields: { ask: 0 } },
  { name: "missing effect text", fields: { effectText: undefined } },
  { name: "non-string effect text", fields: { effectText: 0 } },
])("rejects a $name", ({ fields }) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(decodeCard(JSON.stringify({ ...retryPipeline, ...fields })));
    assert.strictEqual(Exit.isFailure(result), true);
  }),
);

it.effect.each([
  { name: "empty JSON text", input: "" },
  { name: "a truncated JSON object", input: "{" },
  { name: "JSON null", input: "null" },
])("rejects $name as a card", ({ input }) =>
  Effect.gen(function* () {
    assert.strictEqual(Exit.isFailure(yield* Effect.exit(decodeCard(input))), true);
  }),
);

it.effect.each([
  { name: "the exact marker", thread: { tags: ["jarvis"] }, expected: true },
  { name: "the exact marker at the end", thread: { tags: ["queued", "jarvis"] }, expected: true },
  {
    name: "a repeated marker among other tags",
    thread: { tags: ["a", "jarvis", "jarvis", "b"] },
    expected: true,
  },
  { name: "different casing", thread: { tags: ["Jarvis"] }, expected: false },
  { name: "a similar prefix", thread: { tags: ["jarvis-x"] }, expected: false },
  { name: "a similar suffix", thread: { tags: ["x-jarvis"] }, expected: false },
  { name: "a day tag only", thread: { tags: ["jarvis:2026-12-01"] }, expected: false },
  { name: "an unrelated tag", thread: { tags: ["queued"] }, expected: false },
  { name: "a space-padded marker", thread: { tags: [" jarvis "] }, expected: false },
  { name: "an empty array", thread: { tags: [] }, expected: false },
  { name: "null tags", thread: { tags: null }, expected: false },
  { name: "missing tags", thread: {}, expected: false },
])("matches the thread marker with $name", ({ thread, expected }) =>
  Effect.sync(() => assert.strictEqual(isJarvisThread(thread), expected)),
);

it.effect("exports the exact thread marker and formats the day tag", () =>
  Effect.sync(() => {
    assert.strictEqual(JARVIS_THREAD_TAG, "jarvis");
    assert.strictEqual(jarvisDayTag("2026-12-01"), "jarvis:2026-12-01");
  }),
);

it.effect.each([
  {
    name: "a day tag without the thread marker",
    thread: { tags: ["jarvis:2026-12-01"] },
    expected: "2026-12-01",
  },
  {
    name: "a valid day after a malformed candidate",
    thread: { tags: ["jarvis", "jarvis:2026-12-1", "jarvis:2026-12-01"] },
    expected: "2026-12-01",
  },
  { name: "the marker alone", thread: { tags: ["jarvis"] }, expected: null },
  { name: "an empty day", thread: { tags: ["jarvis:"] }, expected: null },
  { name: "a malformed day", thread: { tags: ["jarvis:2026-12-1"] }, expected: null },
  { name: "a suffixed day", thread: { tags: ["jarvis:2026-12-01-extra"] }, expected: null },
  { name: "an embedded marker", thread: { tags: ["other:jarvis:2026-12-01"] }, expected: null },
  { name: "a differently cased marker", thread: { tags: ["Jarvis:2026-12-01"] }, expected: null },
  { name: "an empty array", thread: { tags: [] }, expected: null },
  { name: "null tags", thread: { tags: null }, expected: null },
  { name: "missing tags", thread: {}, expected: null },
])("reads the Jarvis day with $name", ({ thread, expected }) =>
  Effect.sync(() => assert.strictEqual(jarvisDayOf(thread), expected)),
);

it.effect.each([
  { name: "empty", day: "" },
  { name: "a short year", day: "026-12-01" },
  { name: "an oversized year", day: "12026-12-01" },
  { name: "a negative year", day: "-2026-12-01" },
  { name: "an unpadded month", day: "2026-1-01" },
  { name: "an unpadded day", day: "2026-12-1" },
  { name: "the wrong separator", day: "2026/12/01" },
  { name: "a timestamp", day: "2026-12-01T00:00:00Z" },
])("rejects a calendar day that is $name", ({ day }) =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(decodeDay(day));
    assert.strictEqual(Exit.isFailure(result), true);
  }),
);

const todayCodec = Schema.fromJsonString(JarvisToday);
const encodeToday = Schema.encodeEffect(todayCodec);
const decodeToday = Schema.decodeUnknownEffect(todayCodec);

it.effect.each([
  {
    name: "a scheduled morning with current and previous threads",
    snapshot: {
      environmentId: EnvironmentId.make("local"),
      day: "2026-12-01",
      today: ThreadId.make("jarvis-today"),
      previous: [
        { day: "2026-11-30", threadId: ThreadId.make("jarvis-yesterday") },
        { day: "2026-11-27", threadId: ThreadId.make("jarvis-friday") },
      ],
      morning: {
        taskId: ScheduledTaskId.make("scheduled-task:jarvis-morning"),
        enabled: true,
        timeOfDay: "08:00",
        weekdays: [1, 2, 3, 4, 5],
        nextRunAt: "2026-12-02T14:00:00.000Z",
      },
      status: { availability: "ready", detail: null },
    },
  },
  {
    name: "a disabled environment with no thread or morning",
    snapshot: {
      environmentId: EnvironmentId.make("local"),
      day: "2026-12-01",
      today: null,
      previous: [],
      morning: null,
      status: { availability: "disabled", detail: "Jarvis is turned off." },
    },
  },
] as const)("round-trips $name", ({ snapshot }) =>
  Effect.gen(function* () {
    const encoded = yield* encodeToday(snapshot);
    assert.deepStrictEqual(JSON.parse(encoded), snapshot);
    assert.deepStrictEqual(yield* decodeToday(encoded), snapshot);
  }),
);

it.effect.each([
  {
    reason: "disabled",
    message: "Jarvis is turned off in this environment's settings.",
  },
  {
    reason: "not-installed",
    message: "Jarvis isn't installed where this environment expects it.",
  },
  { reason: "needs-update", message: "Jarvis needs updating before RuCode can use it." },
  {
    reason: "not-claude",
    message: "Jarvis threads run on Claude; the morning task's model is another provider.",
  },
  { reason: "launch-failed", message: "Today's Jarvis thread couldn't be started." },
] as const satisfies ReadonlyArray<{ reason: JarvisErrorReason; message: string }>)(
  "uses the contracted message for $reason",
  ({ reason, message }) =>
    Effect.sync(() => assert.strictEqual(new JarvisError({ reason }).message, message)),
);

it.effect("appends detail to a launch failure", () =>
  Effect.sync(() =>
    assert.strictEqual(
      new JarvisError({ reason: "launch-failed", detail: "Claude is unavailable." }).message,
      "Today's Jarvis thread couldn't be started. Claude is unavailable.",
    ),
  ),
);

it.effect.each([
  { name: "empty settings", input: {} },
  { name: "existing settings with an unrelated key", input: { slack: { command: "custom" } } },
  { name: "an empty Jarvis object", input: { jarvis: {} } },
  { name: "empty or blank paths", input: { jarvis: { bunPath: "", repoPath: "  " } } },
])("defaults Jarvis in $name", ({ input }) =>
  Effect.gen(function* () {
    const settings = yield* decodeSettings(input);
    assert.deepStrictEqual(settings.jarvis, {
      enabled: false,
      bunPath: "bun",
      repoPath: "~/dev/jarvis",
    });
  }),
);

it.effect("preserves enabled and trims explicit Jarvis paths", () =>
  Effect.gen(function* () {
    const settings = yield* decodeSettings({
      jarvis: { enabled: true, bunPath: " /opt/tools/bun ", repoPath: " ~/src/jarvis " },
    });
    assert.deepStrictEqual(settings.jarvis, {
      enabled: true,
      bunPath: "/opt/tools/bun",
      repoPath: "~/src/jarvis",
    });
  }),
);

it.effect.each([
  {
    name: "the enabled flag",
    input: { enabled: true },
    expected: { enabled: true, bunPath: "bun", repoPath: "~/dev/jarvis" },
  },
  {
    name: "the Bun path",
    input: { bunPath: "/opt/bun" },
    expected: { enabled: false, bunPath: "/opt/bun", repoPath: "~/dev/jarvis" },
  },
  {
    name: "the repository path",
    input: { repoPath: "~/src/jarvis" },
    expected: { enabled: false, bunPath: "bun", repoPath: "~/src/jarvis" },
  },
])("defaults the omitted fields when settings contain only $name", ({ input, expected }) =>
  Effect.gen(function* () {
    const settings = yield* decodeSettings({ jarvis: input });
    assert.deepStrictEqual(settings.jarvis, expected);
  }),
);

it.effect.each([
  {
    name: "enables",
    input: { jarvis: { enabled: true } },
    expected: { jarvis: { enabled: true } },
  },
  {
    name: "disables",
    input: { jarvis: { enabled: false } },
    expected: { jarvis: { enabled: false } },
  },
  {
    name: "changes only paths",
    input: { jarvis: { bunPath: "  ", repoPath: " ~/src/jarvis " } },
    expected: { jarvis: { bunPath: "", repoPath: "~/src/jarvis" } },
  },
  { name: "leaves Jarvis absent", input: {}, expected: {} },
])("decodes a patch that $name", ({ input, expected }) =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* decodeSettingsPatch(input), expected);
  }),
);

it.effect("requires settings-write for Jarvis even when the patch also manages providers", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      new Set(
        requiredScopesForServerSettingsPatch({ jarvis: { enabled: true }, providerInstances: {} }),
      ),
      new Set(["settings:write", "providers:manage"]),
    );
  }),
);

it.effect.each([
  { name: "the Bun path", patch: { jarvis: { bunPath: "/opt/bin/bun" } } },
  { name: "the repository path", patch: { jarvis: { repoPath: "~/src/jarvis" } } },
  { name: "only the enabled flag", patch: { jarvis: { enabled: true } } },
])("requires settings-write and providers-manage when a patch changes $name alone", ({ patch }) =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      new Set(requiredScopesForServerSettingsPatch(patch)),
      new Set(["settings:write", "providers:manage"]),
    );
  }),
);

it.effect("requires only settings-write for a plain setting outside Jarvis", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(
      new Set(requiredScopesForServerSettingsPatch({ fastWorktreeCheckout: true })),
      new Set(["settings:write"]),
    );
  }),
);

it.effect.each([
  { name: "a null object", jarvis: null },
  { name: "a non-boolean flag", jarvis: { enabled: "true" } },
  { name: "a non-string Bun path", jarvis: { bunPath: 0 } },
  { name: "a non-string repository path", jarvis: { repoPath: 0 } },
])("rejects Jarvis settings with $name", ({ jarvis }) =>
  Effect.gen(function* () {
    const settings = yield* Effect.exit(decodeSettings({ jarvis }));
    const patch = yield* Effect.exit(decodeSettingsPatch({ jarvis }));
    assert.strictEqual(Exit.isFailure(settings), true);
    assert.strictEqual(Exit.isFailure(patch), true);
  }),
);
