import { runMessageDraft, type RunStatus } from "@t3tools/client-runtime/runs/presentation";
import { PluginCardError, type PluginRun, type PluginRunRole, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  nextClientRequestId,
  runComposerBlock,
  runComposerHint,
  runComposerHintBlocksSend,
  runDraftFingerprint,
  runDraftUnchanged,
  runSendOutcome,
  runSendPayload,
  type RunComposerBlock,
  type RunComposerHint,
} from "./runComposer.logic";

const MB = 1024 * 1024;

function hint(input: {
  text: string;
  to?: PluginRunRole | undefined;
  sizes?: ReadonlyArray<number> | undefined;
  blockedReason?: string | null | undefined;
  stuck?: boolean | undefined;
}): RunComposerHint | null {
  return runComposerHint({
    draft: runMessageDraft({
      text: input.text,
      to: input.to ?? "supervisor",
      attachmentSizes: input.sizes ?? [],
    }),
    blockedReason: input.blockedReason ?? null,
    stuckRecipient: input.stuck ?? false,
  });
}

describe("runComposerHint", () => {
  it.each([
    {
      name: "blocked beats a refusal, a stuck role and the driver note",
      input: { text: "/compact", to: "driver", stuck: true, blockedReason: "devbox offline" },
      expected: "blocked",
    },
    { name: "a slash command", input: { text: "/compact" }, expected: "slash-command" },
    {
      name: "a slash command after leading spaces",
      input: { text: "   /compact" },
      expected: "slash-command",
    },
    {
      name: "a slash command after a leading newline",
      input: { text: "\n/compact" },
      expected: "slash-command",
    },
    { name: "a shell command", input: { text: "!ls" }, expected: "bang-command" },
    {
      name: "a shell command after leading spaces",
      input: { text: "  !ls" },
      expected: "bang-command",
    },
    { name: "a slash later in the text is fine", input: { text: "see /tmp/log" }, expected: null },
    {
      name: "a refusal beats a stuck role",
      input: { text: "/compact", stuck: true },
      expected: "slash-command",
    },
    {
      name: "too long at one past the character cap",
      input: { text: "a".repeat(65_537) },
      expected: "too-long",
    },
    {
      name: "at the character cap it goes as a file",
      input: { text: "a".repeat(65_536) },
      expected: "file",
    },
    {
      name: "five attachments",
      input: { text: "hi", sizes: [1, 1, 1, 1, 1] },
      expected: "too-many-attachments",
    },
    {
      name: "four attachments go as a file",
      input: { text: "hi", sizes: [1, 1, 1, 1] },
      expected: "file",
    },
    {
      name: "an attachment one byte over 5 MB",
      input: { text: "hi", sizes: [5 * MB + 1] },
      expected: "attachment-too-large",
    },
    {
      name: "an attachment of exactly 5 MB goes as a file",
      input: { text: "hi", sizes: [5 * MB] },
      expected: "file",
    },
    {
      name: "a stuck role beats the delivery notes",
      input: { text: "a\nb", to: "driver", stuck: true },
      expected: "stuck",
    },
    {
      name: "a stuck role shows on an empty draft",
      input: { text: "", stuck: true },
      expected: "stuck",
    },
    {
      name: "several lines are sent as one",
      input: { text: "first\nsecond" },
      expected: "flattened",
    },
    {
      name: "a carriage return also flattens",
      input: { text: "first\r\nsecond" },
      expected: "flattened",
    },
    {
      name: "a single line at the inline byte limit stays inline",
      input: { text: "a".repeat(4000) },
      expected: null,
    },
    {
      name: "one byte over the inline limit goes as a file",
      input: { text: "a".repeat(4001) },
      expected: "file",
    },
    {
      name: "an attachment makes even short text a file",
      input: { text: "hi", sizes: [10] },
      expected: "file",
    },
    {
      name: "an attachment beats the one-line note",
      input: { text: "a\nb", sizes: [10] },
      expected: "file",
    },
    {
      name: "an attachment-only draft goes as a file",
      input: { text: "", sizes: [10] },
      expected: "file",
    },
    {
      name: "a delivery note beats the driver note",
      input: { text: "a\nb", to: "driver" },
      expected: "flattened",
    },
    { name: "the driver note", input: { text: "hello", to: "driver" }, expected: "driver-bypass" },
    {
      name: "the driver note on an empty draft",
      input: { text: "", to: "driver" },
      expected: "driver-bypass",
    },
    {
      name: "nothing for a plain message to the supervisor",
      input: { text: "hello" },
      expected: null,
    },
    { name: "nothing for an empty draft", input: { text: "" }, expected: null },
    {
      name: "nothing for a whitespace-only draft with newlines",
      input: { text: "\n  \n" },
      expected: null,
    },
  ] as const)("$name", ({ input, expected }) => {
    expect(hint(input)).toBe(expected);
  });
});

describe("runComposerHintBlocksSend", () => {
  it.each([
    ["blocked", true],
    ["slash-command", true],
    ["bang-command", true],
    ["too-long", true],
    ["too-many-attachments", true],
    ["attachment-too-large", true],
    ["stuck", true],
    ["file", false],
    ["flattened", false],
    ["driver-bypass", false],
    [null, false],
  ] as const)("%s blocks send: %s", (code, blocks) => {
    expect(runComposerHintBlocksSend(code)).toBe(blocks);
  });
});

const threadId = ThreadId.make("thread-driver");

function run(overrides: Partial<PluginRun> = {}): PluginRun {
  const role = (role: PluginRunRole) => ({
    role,
    sessionId: null,
    threadId,
    incarnation: 1,
    incarnations: 1,
    threadIds: [threadId],
    model: null,
    name: null,
    paneId: null,
    attachCommand: null,
  });
  return {
    slug: "remote-config",
    dir: "/work/remote-config",
    state: "running",
    stateReason: null,
    stateAt: null,
    admission: "open",
    done: false,
    needsPersonCount: 0,
    flags: [],
    flagsAt: null,
    lastCheckIn: null,
    spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
    roles: { driver: role("driver"), supervisor: role("supervisor") },
    messages: [],
    updatedAt: "2026-11-28T12:00:00.000Z",
    closedAt: null,
    ...overrides,
  };
}

function status(kind: RunStatus["kind"], lastSeenAt: string | null = null): RunStatus {
  return { kind, flagCount: 0, resumesAt: null, lastSeenAt, stale: kind === "offline" };
}

const ready = { kind: "ready", steering: true, steeringReason: null } as const;

const blockCases: ReadonlyArray<{
  readonly name: string;
  readonly input: Parameters<typeof runComposerBlock>[0];
  readonly expected: RunComposerBlock | null;
}> = [
  {
    name: "offline carries when it was last seen",
    input: {
      status: status("offline", "2026-11-28T11:48:00.000Z"),
      availability: ready,
      run: run(),
    },
    expected: { kind: "offline", lastSeenAt: "2026-11-28T11:48:00.000Z" },
  },
  {
    name: "offline beats a missing dp",
    input: {
      status: status("offline"),
      availability: { kind: "unavailable", reason: "dp-missing" },
      run: run(),
    },
    expected: { kind: "offline", lastSeenAt: null },
  },
  {
    name: "a closed pair",
    input: { status: status("closed"), availability: ready, run: run({ state: "closed" }) },
    expected: { kind: "closed" },
  },
  {
    name: "a done run",
    input: { status: status("done"), availability: ready, run: run({ done: true }) },
    expected: { kind: "closed" },
  },
  {
    name: "a closed pair stays closed while offline",
    input: { status: status("offline"), availability: ready, run: run({ state: "closed" }) },
    expected: { kind: "closed" },
  },
  {
    name: "steering unavailable carries its reason",
    input: {
      status: status("running"),
      availability: { kind: "ready", steering: false, steeringReason: "terminal-unavailable" },
      run: run(),
    },
    expected: { kind: "steering-unavailable", reason: "terminal-unavailable" },
  },
  {
    name: "an older server without runs cannot steer",
    input: { status: status("running"), availability: { kind: "unsupported" }, run: run() },
    expected: { kind: "steering-unavailable", reason: null },
  },
  ...(["dp-missing", "dp-incompatible", "dp-failed", "claude-signed-out"] as const).map(
    (reason) => ({
      name: reason,
      input: {
        status: status("running"),
        availability: { kind: "unavailable", reason } as const,
        run: run(),
      },
      expected: { kind: reason } as const,
    }),
  ),
  {
    name: "reconnecting does not block",
    input: { status: status("reconnecting"), availability: ready, run: run() },
    expected: null,
  },
  {
    name: "a degraded or rate-limited pair still takes messages",
    input: {
      status: status("rate-limited"),
      availability: ready,
      run: run({ state: "degraded" }),
    },
    expected: null,
  },
  {
    name: "a running pair with steering",
    input: { status: status("running"), availability: ready, run: run() },
    expected: null,
  },
];

describe("runComposerBlock", () => {
  it.each(blockCases)("$name", ({ input, expected }) => {
    expect(runComposerBlock(input)).toEqual(expected);
  });
});

function draft(overrides: Partial<Parameters<typeof runSendPayload>[0]> = {}) {
  return {
    prompt: "hello",
    images: [],
    files: [],
    terminalContexts: [],
    previewAnnotations: [],
    reviewComments: [],
    threadContexts: [],
    environmentContexts: [],
    slackContexts: [],
    replyTo: null,
    ...overrides,
  };
}

describe("runSendPayload", () => {
  it("sends the text and each attachment's name, type, size and bytes", () => {
    const imageFile = new File(["png"], "shot.png", { type: "image/png" });
    const logFile = new File(["log"], "build.log", { type: "text/plain" });
    const payload = runSendPayload(
      draft({
        prompt: "look",
        images: [
          { id: "i1", name: "shot.png", mimeType: "image/png", sizeBytes: 3, file: imageFile },
        ],
        files: [
          { id: "f1", name: "build.log", mimeType: "text/plain", sizeBytes: 3, file: logFile },
        ],
      }),
    );
    expect(payload).toEqual({
      kind: "send",
      text: "look",
      attachments: [
        { fileName: "shot.png", mediaType: "image/png", sizeBytes: 3, file: imageFile },
        { fileName: "build.log", mediaType: "text/plain", sizeBytes: 3, file: logFile },
      ],
    });
  });

  it("sends text alone with no attachments", () => {
    expect(runSendPayload(draft({ prompt: "hi" }))).toEqual({
      kind: "send",
      text: "hi",
      attachments: [],
    });
  });

  it("asks to reattach a file whose bytes are gone", () => {
    expect(
      runSendPayload(
        draft({
          files: [{ id: "f1", name: "a.txt", mimeType: "text/plain", sizeBytes: 3, file: null }],
        }),
      ),
    ).toEqual({ kind: "refused", reason: "reattach" });
  });

  it("asks to reattach before refusing context", () => {
    expect(
      runSendPayload(
        draft({
          files: [{ id: "f1", name: "a.txt", mimeType: "text/plain", sizeBytes: 3, file: null }],
          replyTo: { contextId: "reply" },
        }),
      ),
    ).toEqual({ kind: "refused", reason: "reattach" });
  });

  it.each([
    { name: "a terminal context with text", overrides: { terminalContexts: [{ text: "$ ls" }] } },
    { name: "a preview annotation", overrides: { previewAnnotations: [{}] } },
    { name: "a review comment", overrides: { reviewComments: [{}] } },
    { name: "a thread context", overrides: { threadContexts: [{}] } },
    { name: "an environment context", overrides: { environmentContexts: [{}] } },
    { name: "a Slack context", overrides: { slackContexts: [{}] } },
    { name: "a reply context", overrides: { replyTo: { contextId: "reply" } } },
  ])("refuses $name", ({ overrides }) => {
    expect(runSendPayload(draft(overrides))).toEqual({
      kind: "refused",
      reason: "unsupported-context",
    });
  });

  it("ignores a terminal context whose text expired, as the side chat does", () => {
    expect(runSendPayload(draft({ terminalContexts: [{ text: "" }] }))).toEqual({
      kind: "send",
      text: "hello",
      attachments: [],
    });
  });
});

describe("nextClientRequestId", () => {
  const base = {
    slug: "remote-config",
    to: "supervisor",
    text: "hello",
    attachments: [{ fileName: "a.png", sizeBytes: 10 }],
  } as const;
  const fingerprint = runDraftFingerprint(base);
  const ids = () => {
    let count = 0;
    return () => `id-${++count}`;
  };

  it("mints an id when there is no earlier unknown outcome", () => {
    expect(nextClientRequestId(null, fingerprint, ids())).toEqual({ id: "id-1", fingerprint });
  });

  it("reuses the earlier id while the draft is unchanged", () => {
    const previous = {
      id: "kept",
      fingerprint: runDraftFingerprint({
        ...base,
        attachments: [{ fileName: "a.png", sizeBytes: 10 }],
      }),
    };
    expect(nextClientRequestId(previous, fingerprint, ids())).toEqual({ id: "kept", fingerprint });
  });

  it.each([
    { name: "text", change: { text: "hello!" } },
    { name: "recipient", change: { to: "driver" } },
    { name: "slug", change: { slug: "other-run" } },
    { name: "an attachment name", change: { attachments: [{ fileName: "b.png", sizeBytes: 10 }] } },
    { name: "an attachment size", change: { attachments: [{ fileName: "a.png", sizeBytes: 11 }] } },
    {
      name: "an added attachment",
      change: {
        attachments: [
          { fileName: "a.png", sizeBytes: 10 },
          { fileName: "c.png", sizeBytes: 1 },
        ],
      },
    },
    { name: "a removed attachment", change: { attachments: [] } },
  ] as const)("renews the id when the $name changes", ({ change }) => {
    const changed = runDraftFingerprint({ ...base, ...change });
    expect(nextClientRequestId({ id: "kept", fingerprint }, changed, ids())).toEqual({
      id: "id-1",
      fingerprint: changed,
    });
  });
});

describe("runSendOutcome", () => {
  it("is queued on success", () => {
    expect(runSendOutcome(null)).toEqual({ kind: "queued" });
  });

  it("is refused with the server's message for a plugin card error", () => {
    expect(
      runSendOutcome({ interrupted: false, error: new PluginCardError({ reason: "run-closed" }) }),
    ).toEqual({ kind: "refused", message: "This run has already closed." });
  });

  it("is unknown for an interrupted send", () => {
    expect(runSendOutcome({ interrupted: true, error: undefined })).toEqual({ kind: "unknown" });
  });

  it("is unknown for a transport failure", () => {
    expect(runSendOutcome({ interrupted: false, error: new Error("socket closed") })).toEqual({
      kind: "unknown",
    });
  });
});

describe("runDraftUnchanged", () => {
  const sent = { prompt: "hello", images: [{ id: "i1" }], files: [{ id: "f1" }] };

  it("is unchanged for the same prompt and attachments", () => {
    expect(
      runDraftUnchanged(sent, { prompt: "hello", images: [{ id: "i1" }], files: [{ id: "f1" }] }),
    ).toBe(true);
  });

  it.each([
    { name: "the prompt was edited", live: { ...sent, prompt: "hello again" } },
    { name: "an image was added", live: { ...sent, images: [{ id: "i1" }, { id: "i2" }] } },
    { name: "a file was removed", live: { ...sent, files: [] } },
    { name: "a file was swapped", live: { ...sent, files: [{ id: "f2" }] } },
    { name: "the draft is gone", live: null },
  ])("is changed when $name", ({ live }) => {
    expect(runDraftUnchanged(sent, live)).toBe(false);
  });
});
