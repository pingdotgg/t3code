import { assert, it } from "@effect/vitest";
import {
  ContextHandoffId,
  EnvironmentId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2ProviderTurn,
  OrchestrationV2RunAttempt,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";

import { findInRows, findMatchAt } from "../../components/thread/threadFind.ts";
import * as Projection from "../../../testkit/fixtures/Timeline.ts";
import { mSource } from "gt-i18n";
import { messagesFor } from "../../i18n/messages.ts";

import {
  dividerModelText,
  latestForkTarget,
  liveWorkEntryLabel,
  projectThreadSnapshot,
  snapshotFromDetail,
  ThreadRow,
  workEntryLabel,
  workEntryThreadRead,
} from "./timeline.ts";
import {
  at,
  attachmentMessage,
  item,
  message,
  projection,
  run,
} from "../../../testkit/fixtures/Turns.ts";

const noScope = { cwd: undefined, windowsDrivePaths: undefined };

const decodeRuntimeRequest = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2RuntimeRequest),
);
const decodeAttempt = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2RunAttempt));
const decodeProviderTurn = Schema.decodeUnknownSync(OrchestrationV2ProviderTurn);

const attempt = (id: string, attemptOrdinal: number, status: "superseded" | "running") =>
  decodeAttempt({
    id,
    runId: "run-1",
    attemptOrdinal,
    rootNodeId: `node-${id}`,
    providerInstanceId: "devReplay",
    providerThreadId: "provider-thread-1",
    providerTurnId: null,
    reason: attemptOrdinal === 1 ? "initial" : "steering_restart",
    status,
    startedAt: null,
    completedAt: null,
  });

const userItem = (
  ordinal: number,
  id: string,
  text: string,
  inputIntent: "turn_start" | "steer" = "turn_start",
) =>
  item(ordinal, {
    id,
    type: "user_message",
    messageId: `msg-${id}`,
    inputIntent,
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  });

it("offers Edit from here on the first run only once the thread's start is loaded, as apps/web (#54176)", () => {
  const forkMarker = (targetThreadId: string) => ({
    ...item(0, {
      id: `fork-${targetThreadId}`,
      type: "fork",
      runId: null,
      providerThreadId: undefined,
      source: { type: "run", threadId: "parent", runId: "parent-run" },
      targetThreadId,
    }),
    visibility: "synthetic" as const,
  });
  const page = (marker: ReadonlyArray<ReturnType<typeof forkMarker>>) => ({
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-first")],
    messages: [message("msg-first", "run-1", "First")],
    checkpointScopes: [Projection.checkpointScope("thread-1", "scope-root")],
    checkpoints: [Projection.checkpoint("thread-1", "checkpoint-start", "scope-root")],
    visibleTurnItems: [...marker, userItem(1, "first", "First")],
  });
  const rewindOf = (snapshotProjection: ReturnType<typeof page>, hasEarlier: boolean) => {
    const row = projectThreadSnapshot(snapshotProjection, {
      hasEarlier,
      loadingEarlier: false,
      earlierError: null,
    }).rows.find((candidate) => candidate._tag === "UserMessage");
    assert.strictEqual(row?._tag, "UserMessage");
    return row?._tag === "UserMessage" ? row.rewind : undefined;
  };
  assert.isNotNull(rewindOf(page([]), false));
  assert.isNotNull(rewindOf(page([forkMarker("thread-1")]), true));
  // Without this thread's marker, or with only a parent's, older local runs may be paged out.
  assert.isNull(rewindOf(page([]), true));
  assert.isNull(rewindOf(page([forkMarker("parent")]), true));
});

it("leaves a turn of workspace setup, a system notice and its answer unfolded", () => {
  // A Codex turn as the server records it: setup, an MCP notice, the answer and a checkpoint.
  const turn = {
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user")],
    messages: [message("msg-user", "run-1", "Reply with pong")],
    visibleTurnItems: [
      item(0, {
        id: "user-1",
        type: "user_message",
        messageId: "msg-user",
        inputIntent: "turn_start",
        text: "Reply with pong",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
      item(1, {
        id: "setup-1",
        type: "command_execution",
        title: "Workspace ready",
        input: "Preparing workspace",
        output: "Workspace preparation completed.",
        exitCode: 0,
      }),
      item(2, {
        id: "notice-1",
        type: "system_notice",
        level: "warning",
        message: "The planetscale MCP server is not logged in.",
        providerThreadId: "provider-thread-1",
        mcpSignIn: { server: "planetscale" },
      }),
      item(3, {
        id: "answer-1",
        type: "assistant_message",
        messageId: "msg-answer",
        text: "pong",
        streaming: false,
      }),
      item(4, {
        id: "checkpoint-1",
        type: "checkpoint",
        checkpointId: "cp-1",
        scopeId: "scope-root",
        files: [],
      }),
    ],
  };
  const rows = projectThreadSnapshot(turn).rows;
  assert.isFalse(rows.some((row) => row._tag === "TurnFold"));
  const notice = rows.find((row) => row._tag === "Notice");
  assert.strictEqual(notice?._tag === "Notice" ? notice.foldId : "missing", null);

  // Older turns paged in without their run record still fold, as apps/web's do.
  const paged = { ...projection, runs: [] };
  assert.isTrue(projectThreadSnapshot(paged).rows.some((row) => row._tag === "TurnFold"));
});

it("finds matches in rows the virtual list has not rendered", () => {
  const rows = [
    ThreadRow.UserMessage({
      id: "u1",
      messageId: "u1",
      runId: null,
      text: "Add clamp",
      createdAt: "",
      attachments: [],
      images: [],
      context: [],
      guest: null,
      attribution: null,
      sender: null,
      intent: "",
      unread: false,
      rewind: null,
    }),
    ThreadRow.AssistantMessage({
      id: "a1",
      messageId: "a1",
      foldId: null,
      runId: null,
      text: "clamp(1); Clamp(2)",
      streaming: false,
      createdAt: "",
      updatedAt: "",
      status: "completed",
      embedsResult: false,
      canFork: false,
    }),
  ];
  const result = findInRows(rows, " CLAMP ", noScope);
  assert.strictEqual(result.total, 3);
  assert.deepStrictEqual(findMatchAt(result, 2), { rowId: "a1", occurrence: 1 });
  assert.deepStrictEqual(findMatchAt(result, 0), { rowId: "u1", occurrence: 0 });
});

it("find matches a file link's label across its line break, and not its hidden path", () => {
  const rows = [
    ThreadRow.AssistantMessage({
      id: "a1",
      messageId: "a1",
      foldId: null,
      runId: null,
      text: "See [important\ndescription](/tmp/actual.ts)",
      streaming: false,
      createdAt: "",
      updatedAt: "",
      status: "completed",
      embedsResult: false,
      canFork: false,
    }),
  ];
  assert.strictEqual(findInRows(rows, "important description", noScope).total, 1);
  assert.strictEqual(findInRows(rows, "/tmp", noScope).total, 0);
});

it("find reads an inline drive path as code where the thread's host can't open it", () => {
  const rows = [
    ThreadRow.AssistantMessage({
      id: "a1",
      messageId: "a1",
      foldId: null,
      runId: null,
      text: "Open `C:\\work\\app.ts:42`.",
      streaming: false,
      createdAt: "",
      updatedAt: "",
      status: "completed",
      embedsResult: false,
      canFork: false,
    }),
  ];
  const scope = (windowsDrivePaths: boolean) => ({ cwd: "/work", windowsDrivePaths });
  assert.strictEqual(findInRows(rows, "C:\\work", scope(false)).total, 1);
  assert.strictEqual(findInRows(rows, "C:\\work", scope(true)).total, 0);
  assert.strictEqual(findInRows(rows, "app.ts · L42", scope(true)).total, 1);
});

it("keeps unchanged rows by identity while a response streams", () => {
  const streaming = (text: string) =>
    item(3, {
      id: "answer-1",
      type: "assistant_message",
      messageId: "msg-answer",
      text,
      streaming: true,
    });
  const withAnswer = (text: string) => ({
    ...projection,
    runs: [run("run-1", 1, "running", "msg-user", { completedAt: null })],
    visibleTurnItems: [...projection.visibleTurnItems.slice(0, 3), streaming(text)],
  });
  // The stream replaces only the item that changed; the others keep their identity.
  const first = withAnswer("Add");
  const before = projectThreadSnapshot(first);
  const after = projectThreadSnapshot({
    ...first,
    visibleTurnItems: [...first.visibleTurnItems.slice(0, 3), streaming("Added")],
  });
  const changed = after.rows.filter((row, index) => row !== before.rows[index]);
  // The working row heads the running turn, as apps/web's, so it sits before the answer.
  assert.deepStrictEqual(
    changed.map((row) => row._tag),
    ["Working", "AssistantMessage"],
  );
});

it("times a notification-started turn from the notification and hides interrupt signals", () => {
  const notified = (ordinal: number, fields: Projection.TurnItemFields) =>
    item(ordinal, { ...fields, runId: "run-2" });
  const snapshot = projectThreadSnapshot({
    ...projection,
    runs: [
      run("run-1", 1, "completed", "msg-user", { workStartedAt: at(0) }),
      // A notification turn keeps its run's first workStartedAt, minutes before it began.
      run("run-2", 2, "completed", "msg-user", { workStartedAt: at(0) }),
      run("run-3", 3, "completed", "msg-user"),
    ],
    visibleTurnItems: [
      ...projection.visibleTurnItems,
      notified(40, {
        id: "note-1",
        type: "notification",
        source: { kind: "monitor" },
        outcome: "completed",
        summary: "#1: checks passed",
      }),
      notified(45, { id: "cmd-3", type: "command_execution", input: "gh pr checks", exitCode: 0 }),
      notified(51, {
        id: "answer-2",
        type: "assistant_message",
        messageId: "msg-answer-2",
        text: "Merged.",
        streaming: false,
      }),
      item(52, {
        id: "stop-1",
        type: "run_interrupt_request",
        message: "Stopped by user",
        runId: "run-3",
      }),
    ],
  });
  const tags = snapshot.rows.map((row) => row._tag);
  assert.include(tags, "Notification");
  assert.notInclude(
    snapshot.rows.flatMap((row) => (row._tag === "Notice" ? [row.message] : [])),
    "Stopped by user",
  );
  const folds = snapshot.rows.filter((row) => row._tag === "TurnFold");
  // As apps/web: each turn runs from its prompt or notification to its answer.
  assert.deepStrictEqual(
    folds.map((row) => row.durationMs),
    [3000, 11000],
  );
});

it("shows an annotation's screenshot in its chip, not again beside the message", () => {
  const row = projectThreadSnapshot(attachmentMessage).rows.find(
    (candidate) => candidate._tag === "UserMessage",
  );
  assert(row?._tag === "UserMessage");
  assert.deepStrictEqual(
    row.images.map((image) => image.name),
    ["a.png", "b.png"],
  );
  assert.deepStrictEqual(
    row.context.find((chip) => chip.kind === "preview-annotation")?.screenshot?.name,
    "preview-annotation-sidebar.png",
  );
});

it("names a read file from the workspace's folder, as apps/web does", () => {
  const snapshot = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user")],
    visibleTurnItems: [
      item(0, {
        id: "read-1",
        type: "dynamic_tool",
        toolName: "Read",
        input: { file_path: "/repos/acme-widgets/package.json" },
      }),
    ],
  });
  const group = snapshot.rows.find((row) => row._tag === "WorkGroup");
  assert(group?._tag === "WorkGroup");
  const [entry] = group.entries;
  assert(entry !== undefined);
  assert.strictEqual(
    workEntryLabel(entry, mSource, "/repos/acme-widgets"),
    "Read acme-widgets/package.json",
  );
});

it("asks an open question in the composer and notes it in the timeline", () => {
  const asked = item(4, {
    id: "question-1",
    type: "user_input_request",
    requestId: "req-1",
    questions: [
      {
        id: "db",
        header: "Database",
        question: "Which database?",
        options: [{ label: "SQLite", description: "Embedded" }],
      },
    ],
  });
  const request = decodeRuntimeRequest({
    id: "req-1",
    nodeId: "node-1",
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "user_input",
    status: "pending",
    responseCapability: { type: "message" },
    createdAt: "2026-01-01T00:00:00.000Z",
    resolvedAt: null,
  });
  const snapshot = projectThreadSnapshot({
    ...projection,
    runtimeRequests: [request],
    turnItems: [asked.item],
    visibleTurnItems: [...projection.visibleTurnItems, asked],
  });
  assert.deepStrictEqual(
    snapshot.meta.pendingQuestions.map(
      ({ requestId, dismissible, canRespond, answersByMessage, questions }) => ({
        requestId,
        dismissible,
        canRespond,
        answersByMessage,
        options: questions[0]?.options.map((option) => option.value),
      }),
    ),
    [
      {
        requestId: RuntimeRequestId.make("req-1"),
        dismissible: true,
        canRespond: true,
        answersByMessage: true,
        options: ["SQLite"],
      },
    ],
  );
  const labels = snapshot.rows.flatMap((row) =>
    row._tag === "WorkGroup" ? row.entries.map((entry) => mSource(entry.label)) : [],
  );
  assert.include(labels, "Input requested");
});

it("an optional choice left empty keeps its None selected copy for the view to resolve", () => {
  const answered = item(4, {
    id: "question-2",
    type: "user_input_request",
    requestId: "req-2",
    questions: [
      {
        id: "extras",
        header: "Extras",
        question: "Which extras?",
        multiSelect: true,
        options: [{ label: "Cheese", description: "On top" }],
      },
    ],
    questionAnswer: { requestId: "req-2", answers: { extras: [] }, attachmentsByQuestionId: {} },
  });
  const snapshot = projectThreadSnapshot({
    ...projection,
    turnItems: [answered.item],
    visibleTurnItems: [...projection.visibleTurnItems, answered],
  });
  const entry = snapshot.rows
    .flatMap((row) => (row._tag === "WorkGroup" ? row.entries : []))
    .find((candidate) => candidate.qa.length > 0);
  assert.deepStrictEqual(entry?.qa, [
    { question: "Which extras?", text: "", files: [], noneSelected: true },
  ]);
  assert.strictEqual(entry?.answer, "None selected");
});

it("a running turn's last group stays live after its step succeeds, as apps/web", () => {
  const running = (status: "running" | "completed" | "interrupted" | "failed") => ({
    ...projection,
    runs: [run("run-1", 1, "running", "msg-user")],
    messages: [message("msg-user", "run-1", "List the files")],
    visibleTurnItems: [
      item(0, {
        id: "user-1",
        type: "user_message",
        messageId: "msg-user",
        inputIntent: "turn_start",
        text: "List the files",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
      item(1, { id: "cmd-1", type: "command_execution", input: "ls src", status }),
    ],
  });

  const live = projectThreadSnapshot(running("running")).rows;
  const group = live.find((row) => row._tag === "WorkGroup");
  assert.isTrue(group?._tag === "WorkGroup" && group.live);
  assert.strictEqual(
    group?._tag === "WorkGroup" ? liveWorkEntryLabel(group.entries[0]!, mSource, "", true) : "",
    "Running ls",
  );
  assert.isFalse(live.some((row) => row._tag === "Thinking"));

  // On a Windows host a bare relative path names its program, as apps/web's.
  const venv = projectThreadSnapshot({
    ...running("running"),
    visibleTurnItems: [
      running("running").visibleTurnItems[0]!,
      item(1, {
        id: "cmd-venv",
        type: "command_execution",
        input: String.raw`.venv\Scripts\python.exe -m pytest`,
        status: "running",
      }),
    ],
  }).rows.find((row) => row._tag === "WorkGroup");
  assert.strictEqual(
    venv?._tag === "WorkGroup" ? liveWorkEntryLabel(venv.entries[0]!, mSource, "", true, true) : "",
    "Running python.exe",
  );

  // apps/web latestToolKeepsActivityLive: a step that succeeded keeps the row live, no Thinking.
  const done = projectThreadSnapshot(running("completed")).rows.at(-1);
  assert.isTrue(done?._tag === "WorkGroup" && done.live && done.idle !== true);

  // A stopped step idles the live row and Thinking follows it; a failed one ends it.
  const stopped = projectThreadSnapshot(running("interrupted")).rows;
  assert.isTrue(stopped.some((row) => row._tag === "WorkGroup" && row.idle === true));
  assert.strictEqual(stopped.at(-1)?._tag, "Thinking");
  const failed = projectThreadSnapshot(running("failed")).rows;
  assert.isFalse(failed.some((row) => row._tag === "WorkGroup" && row.live));
  assert.strictEqual(failed.at(-1)?._tag, "Thinking");
});

it("a live row names the running command, not a Read sent with it that waits its turn, as apps/web (#63300)", () => {
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "running", "msg-user")],
    messages: [message("msg-user", "run-1", "Copy the shot")],
    visibleTurnItems: [
      item(0, {
        id: "user-1",
        type: "user_message",
        messageId: "msg-user",
        inputIntent: "turn_start",
        text: "Copy the shot",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
      item(1, { id: "cmd-1", type: "command_execution", input: "sleep 60", status: "running" }),
      item(2, {
        id: "read-1",
        type: "dynamic_tool",
        toolName: "Read",
        input: { file_path: "/repo/shot.png" },
        status: "running",
      }),
    ],
  }).rows;
  const group = rows.find((row) => row._tag === "WorkGroup");
  assert(group?._tag === "WorkGroup" && group.live);
  const named = group.entries.find((entry) => entry.id === group.runningId);
  assert.strictEqual(named && liveWorkEntryLabel(named, mSource, "", true), "Running sleep");
});

it("keeps a secret request still waiting on this thread below newer replies, as apps/web (#60711)", () => {
  const withSecret = (secretStatus: "pending" | "saved") =>
    projectThreadSnapshot({
      ...projection,
      runs: [run("run-1", 1, "running", "msg-user")],
      messages: [message("msg-user", "run-1", "Deploy it")],
      visibleTurnItems: [
        item(0, {
          id: "user-1",
          type: "user_message",
          messageId: "msg-user",
          inputIntent: "turn_start",
          text: "Deploy it",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        }),
        item(1, {
          id: "secret-1",
          type: "secret_request",
          label: "DEPLOY_TOKEN",
          reason: "To push the release.",
          secretStatus,
        }),
        item(2, {
          id: "answer-1",
          type: "assistant_message",
          messageId: "msg-answer",
          text: "Waiting for the token.",
          streaming: false,
        }),
      ],
    }).rows.flatMap((row) =>
      row._tag === "SecretRequest" || row._tag === "AssistantMessage" ? [row._tag] : [],
    );
  assert.deepStrictEqual(withSecret("pending"), ["AssistantMessage", "SecretRequest"]);
  // Once answered it stays where it was asked.
  assert.deepStrictEqual(withSecret("saved"), ["SecretRequest", "AssistantMessage"]);
});

it("a queued request that asks for a result waits for its own turn instead of steering, as apps/web (#50776)", () => {
  const queued = (fields: Parameters<typeof run>[4]) =>
    projectThreadSnapshot({
      ...projection,
      runs: [
        run("run-1", 1, "preparing", "msg-user"),
        run("run-2", 2, "queued", "msg-queued", fields),
      ],
    }).meta.queued[0]?.send;
  assert.strictEqual(queued({}), "steer");
  assert.strictEqual(queued({ outputSchema: { type: "object" } }), null);
  assert.strictEqual(queued({ freshContext: true }), null);
});

it("a compaction replaces the one right before it in the same run, unless that one failed, as apps/web (#62339)", () => {
  const compaction = (id: string, ordinal: number, status: "completed" | "running" | "failed") =>
    item(ordinal, { id, type: "compaction", status, driver: null, runId: "run-1" });
  const rows = (items: ReadonlyArray<ReturnType<typeof item>>, zen = false) =>
    projectThreadSnapshot(
      {
        ...projection,
        runs: [run("run-1", 1, "running", "msg-user")],
        messages: [message("msg-user", "run-1", "Keep going")],
        visibleTurnItems: items,
      },
      undefined,
      zen ? "zen" : "showAll",
    )
      .rows.filter((row) => row._tag === "Compaction")
      .map((row) => row.id);
  assert.deepStrictEqual(rows([compaction("c1", 0, "completed"), compaction("c2", 1, "running")]), [
    "c2",
  ]);
  const command = item(1, {
    id: "cmd",
    type: "command_execution",
    input: "ls",
    output: "ok",
    exitCode: 0,
    runId: "run-1",
  });
  assert.deepStrictEqual(
    rows([compaction("c1", 0, "completed"), command, compaction("c2", 2, "running")], true),
    ["c2"],
  );
  assert.deepStrictEqual(rows([compaction("c1", 0, "failed"), compaction("c2", 1, "running")]), [
    "c1",
    "c2",
  ]);
});

it("a message that starts a fresh session is headed by a New session divider", () => {
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user")],
    messages: [message("msg-user", "run-1", "Start over")],
    visibleTurnItems: [
      item(0, {
        id: "user-1",
        type: "user_message",
        messageId: "msg-user",
        inputIntent: "turn_start",
        text: "Start over",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        freshContext: true,
      }),
    ],
  }).rows;
  const at = rows.findIndex((row) => row._tag === "UserMessage");
  const divider = rows[at - 1];
  assert.strictEqual(divider?._tag === "Divider" ? mSource(divider.label) : "", "New session");
});

it("a context handoff names the models it moved from and to, as apps/web's", () => {
  const handoff = (status: "completed" | "failed") =>
    projectThreadSnapshot({
      ...projection,
      runs: [],
      messages: [],
      visibleTurnItems: [
        item(0, {
          id: "handoff-1",
          type: "handoff",
          status,
          contextHandoffId: ContextHandoffId.make("handoff-1"),
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread-1")],
          toProviderThreadId: ProviderThreadId.make("provider-thread-2"),
          fromProviderInstanceIds: [ProviderInstanceId.make("codex")],
          toProviderInstanceId: ProviderInstanceId.make("claude"),
          fromModelSelections: [{ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" }],
          toModel: "opus",
          strategy: "full_thread_summary",
        }),
      ],
    }).rows.find((row) => row._tag === "Divider");
  const done = handoff("completed");
  assert.deepStrictEqual(
    done?._tag === "Divider" ? [mSource(done.label), done.detail, done.failed] : [],
    ["Context handoff", "gpt-5 → opus", undefined],
  );
  const failed = handoff("failed");
  assert.isTrue(failed?._tag === "Divider" && failed.failed === true);
});

it("gives the meta row only to a run's last reply, and none while the run still answers", () => {
  const replies = (status: "completed" | "running") =>
    projectThreadSnapshot({
      ...projection,
      runs: [run("run-1", 1, status, "msg-user")],
      visibleTurnItems: [
        item(0, {
          id: "early-1",
          type: "assistant_message",
          messageId: "msg-early",
          text: "Looking at the module.",
          streaming: false,
        }),
        item(1, { id: "cmd-1", type: "command_execution", input: "ls", output: "", exitCode: 0 }),
        item(2, {
          id: "answer-1",
          type: "assistant_message",
          messageId: "msg-answer",
          text: "Done.",
          streaming: false,
        }),
      ],
    }).rows.flatMap((row) => (row._tag === "AssistantMessage" ? [[row.text, row.showMeta]] : []));
  assert.deepStrictEqual(replies("completed"), [
    ["Looking at the module.", false],
    ["Done.", true],
  ]);
  assert.deepStrictEqual(replies("running"), [
    ["Looking at the module.", false],
    ["Done.", false],
  ]);
});

it("moves a reply's footer below the tool work that followed it in its run, as apps/web (#9384)", () => {
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user")],
    visibleTurnItems: [
      projection.visibleTurnItems[0]!,
      item(1, {
        id: "answer-1",
        type: "assistant_message",
        messageId: "msg-answer",
        text: "Running the tests now.",
        streaming: false,
      }),
      item(2, { id: "cmd-1", type: "command_execution", input: "ls", output: "", exitCode: 0 }),
    ],
  }).rows;
  assert.deepStrictEqual(
    rows.flatMap((row) =>
      row._tag === "AssistantMessage"
        ? [`reply:${String(row.showMeta)}`]
        : row._tag === "WorkGroup"
          ? ["work"]
          : row._tag === "AssistantMeta"
            ? [`meta:${row.reply.id}`]
            : [],
    ),
    ["reply:false", "work", "meta:answer-1"],
  );
});

it("a steer after a reply that answered leaves no empty Worked row above it, as apps/web", () => {
  const user = (ordinal: number, id: string, inputIntent: "turn_start" | "steer") =>
    item(ordinal, {
      id,
      type: "user_message",
      messageId: `msg-${id}`,
      inputIntent,
      text: id,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    });
  const reply = (ordinal: number, id: string, text: string) =>
    item(ordinal, {
      id,
      type: "assistant_message",
      messageId: `msg-${id}`,
      text,
      streaming: false,
    });
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-prompt")],
    messages: [message("msg-prompt", "run-1", "prompt")],
    visibleTurnItems: [
      user(0, "prompt", "turn_start"),
      reply(
        1,
        "reply",
        "The command writes a single line of JSON to standard output. Each line contains the command result, its exit status and any errors.",
      ),
      user(2, "steer", "steer"),
      item(3, { id: "cmd-1", type: "command_execution", input: "ls", output: "", exitCode: 0 }),
      reply(4, "final", "Done."),
    ],
  }).rows;
  assert.deepStrictEqual(
    rows.flatMap((row) => (row._tag === "TurnFold" ? [row.id] : [])),
    ["fold:run-1:steer:steer"],
  );
});

it("a stopped turn stays itemized until a newer run starts, then folds, as apps/web (#63910)", () => {
  const stopped = {
    ...projection,
    runs: [run("run-1", 1, "interrupted", "msg-user")],
    messages: [message("msg-user", "run-1", "Add a clamp helper")],
    visibleTurnItems: [
      ...projection.visibleTurnItems,
      item(4, { id: "stop-1", type: "run_interrupt_result", message: "Stopped by the user" }),
    ],
  };
  const folds = (snapshot: typeof stopped) =>
    projectThreadSnapshot(snapshot).rows.flatMap((row) =>
      row._tag === "TurnFold" ? [row.id] : [],
    );
  assert.deepStrictEqual(folds(stopped), []);
  const next = {
    ...stopped,
    runs: [...stopped.runs, run("run-2", 2, "running", "msg-next")],
    messages: [...stopped.messages, message("msg-next", "run-2", "Carry on")],
    visibleTurnItems: [
      ...stopped.visibleTurnItems,
      item(5, {
        id: "user-next",
        runId: RunId.make("run-2"),
        type: "user_message",
        messageId: "msg-next",
        inputIntent: "turn_start",
        text: "Carry on",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
    ],
  };
  assert.deepStrictEqual(folds(next), ["fold:run-1"]);
});

it("puts a stopped reply's footer below the interrupt line, with no second badge (#53138)", () => {
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "interrupted", "msg-user")],
    visibleTurnItems: [
      projection.visibleTurnItems[0]!,
      item(1, {
        id: "answer-1",
        type: "assistant_message",
        status: "interrupted",
        messageId: "msg-answer",
        text: "Starting on it.",
        streaming: false,
      }),
      item(2, { id: "stop-1", type: "run_interrupt_result", message: "Stopped by the user" }),
    ],
  }).rows;
  assert.deepStrictEqual(
    rows.flatMap((row) =>
      row._tag === "AssistantMessage"
        ? [`reply:${String(row.showMeta)}:${String(row.metaBelow)}`]
        : row._tag === "Divider"
          ? ["stop"]
          : row._tag === "AssistantMeta"
            ? [`meta:${row.reply.status}`]
            : [],
    ),
    ["reply:false:true", "stop", "meta:interrupted"],
  );
});

it("an async notification after the answer neither ends the turn nor takes its meta row (#48522)", () => {
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user")],
    visibleTurnItems: [
      projection.visibleTurnItems[0]!,
      item(1, { id: "cmd-1", type: "command_execution", input: "ls", output: "", exitCode: 0 }),
      item(2, {
        id: "answer-1",
        type: "assistant_message",
        messageId: "msg-answer",
        text: "Done.",
        streaming: false,
      }),
      item(3, {
        id: "async-1",
        type: "assistant_message",
        messageId: "msg-async",
        text: "A background task finished.",
        streaming: false,
        delivery: "async",
      }),
    ],
  }).rows;
  assert.deepStrictEqual(
    rows.flatMap((row) =>
      row._tag === "AssistantMessage" ? [[row.text, row.showMeta, row.foldId === null]] : [],
    ),
    [
      ["Done.", true, true],
      ["A background task finished.", false, true],
    ],
  );
});

it("folds a failed turn's tool calls and keeps its failure in view, as apps/web (#49837)", () => {
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "failed", "msg-user")],
    visibleTurnItems: [
      projection.visibleTurnItems[0]!,
      item(1, { id: "cmd-1", type: "command_execution", input: "ls", output: "", exitCode: 0 }),
      item(2, {
        id: "answer-1",
        type: "assistant_message",
        messageId: "msg-answer",
        text: "Listed the files.",
        streaming: false,
      }),
      item(3, {
        id: "error-1",
        type: "error",
        status: "failed",
        failure: { class: "provider_error", message: "Stream ended", code: null, retryable: null },
      }),
    ],
  }).rows;
  const fold = rows.find((row) => row._tag === "TurnFold");
  assert.isDefined(fold);
  const group = rows.find((row) => row._tag === "WorkGroup");
  assert.strictEqual(group?._tag === "WorkGroup" ? group.foldId : null, fold?.id);
  const failure = rows.find((row) => row._tag === "ProviderError");
  assert.isTrue(failure !== undefined && !("foldId" in failure && failure.foldId !== null));
});

it("keeps the real answer in view when a short sign-off and an empty reply follow it (#47146)", () => {
  const answer = `## Summary\n\n${"The clamp helper now bounds every input. ".repeat(8)}`;
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user")],
    visibleTurnItems: [
      projection.visibleTurnItems[0]!,
      item(1, { id: "cmd-1", type: "command_execution", input: "ls", output: "", exitCode: 0 }),
      item(2, {
        id: "answer-1",
        type: "assistant_message",
        messageId: "msg-answer",
        text: answer,
        streaming: false,
      }),
      item(3, {
        id: "watch-1",
        type: "dynamic_tool",
        toolName: "watch_pull_request",
        input: {},
        output: null,
      }),
      item(4, {
        id: "signoff-1",
        type: "assistant_message",
        messageId: "msg-signoff",
        text: "Watching the PR.",
        streaming: false,
      }),
      item(5, {
        id: "blank-1",
        type: "assistant_message",
        messageId: "msg-blank",
        text: "",
        streaming: false,
      }),
    ],
  }).rows;
  const replies = rows.flatMap((row) =>
    row._tag === "AssistantMessage" ? [[row.id, row.foldId]] : [],
  );
  assert.deepStrictEqual(replies, [
    ["answer-1", null],
    ["signoff-1", null],
  ]);
  assert.isTrue(rows.some((row) => row._tag === "TurnFold"));
});

it("folds a steered-away attempt's output under one Superseded attempt row", () => {
  // apps/web deriveSupersededAttemptFolds: a steer restarted the run in a new attempt.
  const steered = (phase?: "final_answer") => ({
    ...projection,
    runs: [run("run-1", 1, "running", "msg-user-1", { completedAt: null })],
    attempts: [attempt("attempt-1", 1, "superseded"), attempt("attempt-2", 2, "running")],
    visibleTurnItems: [
      userItem(0, "user-1", "Build it"),
      item(1, {
        id: "old-reply",
        type: "assistant_message",
        messageId: "msg-old",
        text: "Starting on it",
        streaming: false,
        nodeId: "node-attempt-1",
        ...(phase === undefined ? {} : { phase }),
      }),
      item(2, {
        id: "old-cmd",
        type: "command_execution",
        input: "ls",
        output: "",
        exitCode: 0,
        nodeId: "node-attempt-1",
      }),
      { ...userItem(3, "steer-1", "Change direction", "steer") },
      item(4, {
        id: "new-reply",
        type: "assistant_message",
        messageId: "msg-new",
        text: "On it",
        streaming: true,
        nodeId: "node-attempt-2",
      }),
    ],
  });
  const rows = projectThreadSnapshot(steered()).rows;
  const fold = rows.find((row) => row._tag === "AttemptFold");
  assert.strictEqual(fold?.id, "attempt-fold:attempt-1");
  const folded = rows.flatMap((row) =>
    "foldId" in row && row.foldId === "attempt-fold:attempt-1" ? [row.id] : [],
  );
  assert.deepStrictEqual(folded, ["old-reply", "group:old-cmd"]);
  // The fold row comes before what it folds; the steer and the new reply stay in view.
  assert.isBelow(
    rows.findIndex((row) => row._tag === "AttemptFold"),
    rows.findIndex((row) => row.id === "old-reply"),
  );
  const newReply = rows.find((row) => row.id === "new-reply");
  assert.strictEqual(newReply?._tag === "AssistantMessage" ? newReply.foldId : "missing", null);

  // An attempt whose reply was a final answer still answered: nothing folds.
  const retained = projectThreadSnapshot(steered("final_answer")).rows;
  assert.isFalse(retained.some((row) => row._tag === "AttemptFold"));
});

it("keeps an unread steer below the work still going on, as apps/web (#60218)", () => {
  const steered = (status: "pending" | "completed") =>
    projectThreadSnapshot({
      ...projection,
      runs: [run("run-1", 1, "running", "msg-user-1", { completedAt: null })],
      visibleTurnItems: [
        userItem(0, "user-1", "Build it"),
        item(1, { id: "cmd-1", type: "command_execution", input: "ls", exitCode: 0 }),
        (() => {
          const steer = userItem(2, "steer-1", "Also add tests", "steer");
          return { ...steer, item: { ...steer.item, status } };
        })(),
        item(3, { id: "cmd-2", type: "command_execution", input: "pwd", exitCode: 0 }),
      ],
    }).rows.map((row) => row._tag + ":" + row.id);
  const unread = steered("pending");
  // The steer waits at the end, under the turn's work and its live row.
  assert.strictEqual(unread.at(-1), "UserMessage:steer-1");
  assert.isTrue(unread.some((row) => row.startsWith("WorkGroup:")));
  assert.isBelow(
    unread.findIndex((row) => row.includes("cmd-2")),
    unread.indexOf("UserMessage:steer-1"),
  );
  // Once read, the provider placed it, and it stays where it was sent.
  const read = steered("completed");
  assert.isBelow(
    read.indexOf("UserMessage:steer-1"),
    read.findIndex((row) => row.includes("cmd-2")),
  );
});

it("counts a folded wake's own time, not the wait before it, as apps/web (#58145)", () => {
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [
      run("run-1", 1, "completed", "msg-user", { completedAt: at(6) }),
      run("wake-a", 2, "completed", "msg-user", {
        startedAt: at(20),
        completedAt: at(25),
      }),
    ],
    visibleTurnItems: [
      projection.visibleTurnItems[0]!,
      item(1, { id: "cmd-1", type: "command_execution", input: "ls", exitCode: 0 }),
      item(4, {
        id: "child-wake-a",
        type: "subagent",
        subagentId: "wake-a",
        driver: "codex",
        providerInstanceId: "codex",
        origin: "provider_native",
        title: "wake-a",
        prompt: "wake-a",
        result: null,
        childThreadId: null,
        status: "completed",
      }),
      item(6, {
        id: "launched",
        type: "assistant_message",
        messageId: "msg-launched",
        text: "launched",
        streaming: false,
      }),
      item(20, {
        id: "wake-a-notice",
        runId: "wake-a",
        type: "notification",
        source: { kind: "delegated_task", taskIds: ["wake-a"] },
        outcome: "completed",
        summary: "wake-a-notice",
      }),
      item(22, {
        id: "read-a",
        runId: "wake-a",
        type: "command_execution",
        input: "read",
        exitCode: 0,
      }),
      item(25, {
        id: "summary",
        runId: "wake-a",
        type: "assistant_message",
        messageId: "msg-summary",
        text: "summary",
        streaming: false,
      }),
    ],
  }).rows;
  const fold = rows.find((row) => row._tag === "TurnFold");
  // Six seconds of the launching run and five of the wake run, not the 25 seconds between.
  assert.strictEqual(fold?._tag === "TurnFold" ? fold.durationMs : "missing", 11_000);
});

it.each([
  ["before", 2],
  ["after", 10],
])(
  "keeps a long answer visible when a delegated task's row lands %s it, as apps/web (#66424)",
  (_, childOrdinal) => {
    const child = item(childOrdinal, {
      id: "child-wake-a",
      type: "subagent",
      subagentId: "wake-a",
      driver: "codex",
      providerInstanceId: "codex",
      origin: "provider_native",
      title: "wake-a",
      prompt: "wake-a",
      result: null,
      childThreadId: null,
      status: "completed",
    });
    const rows = projectThreadSnapshot({
      ...projection,
      runs: [
        run("run-1", 1, "completed", "msg-user", { completedAt: at(6) }),
        run("wake-a", 2, "completed", "msg-user", { startedAt: at(20), completedAt: at(25) }),
      ],
      visibleTurnItems: [
        projection.visibleTurnItems[0]!,
        item(1, { id: "delegate", type: "command_execution", input: "delegate", exitCode: 0 }),
        ...(childOrdinal < 5 ? [child] : []),
        item(5, {
          id: "summary",
          type: "assistant_message",
          messageId: "msg-summary",
          text: "### What changes for US tenants\n\n- Calling hours now have a default window.\n- Launches refuse to start without a valid timezone.\n- Sports drops the old regional copy.",
          streaming: false,
        }),
        ...(childOrdinal > 5 ? [child] : []),
        item(20, {
          id: "wake-a-notice",
          runId: "wake-a",
          type: "notification",
          source: { kind: "delegated_task", taskIds: ["wake-a"] },
          outcome: "completed",
          summary: "wake-a-notice",
        }),
        item(21, {
          id: "check-size",
          runId: "wake-a",
          type: "command_execution",
          input: "du",
          exitCode: 0,
        }),
        item(22, {
          id: "read-logs",
          runId: "wake-a",
          type: "command_execution",
          input: "cat",
          exitCode: 0,
        }),
        item(25, {
          id: "status",
          runId: "wake-a",
          type: "assistant_message",
          messageId: "msg-status",
          text: "The review approved the PR. Checking the test logs now.",
          streaming: false,
        }),
      ],
    }).rows;
    const shown = rows.flatMap((row) =>
      row._tag === "AssistantMessage" && row.foldId === null ? [row.id] : [],
    );
    assert.deepStrictEqual(shown, ["summary", "status"]);
    // The wake answers on its own: its notice says why it began, above its own fold.
    assert.deepStrictEqual(
      rows.flatMap((row) =>
        (row._tag === "AssistantMessage" ||
          row._tag === "Notification" ||
          row._tag === "TurnFold") &&
        row.id !== "child-wake-a"
          ? [row.id]
          : [],
      ),
      ["fold:run-1", "summary", "wake-a-notice", "fold:wake-a", "status"],
    );
    const wakeFold = rows.flatMap((row) =>
      row._tag === "WorkGroup" && row.foldId === "fold:wake-a" ? [row.id] : [],
    );
    assert.deepStrictEqual(wakeFold, ["group:check-size"]);
    assert.isFalse(
      rows.some(
        (row) =>
          row._tag === "WorkGroup" &&
          row.foldId === null &&
          JSON.stringify(row).includes("read-logs"),
      ),
    );
  },
);

it.each([false, true])(
  "folds finished subagent wakes into the turn that launched them, working=%s, as apps/web (#53157)",
  (working) => {
    const child = (ordinal: number, id: string) =>
      item(ordinal, {
        id: `child-${id}`,
        type: "subagent",
        subagentId: id,
        driver: "codex",
        providerInstanceId: "codex",
        origin: "provider_native",
        title: id,
        prompt: id,
        result: null,
        childThreadId: null,
        status: "completed",
      });
    const wake = (ordinal: number, runId: string, id: string) =>
      item(ordinal, {
        id,
        runId,
        type: "notification",
        source: { kind: "delegated_task", taskIds: [runId] },
        outcome: "completed",
        summary: id,
      });
    const command = (ordinal: number, runId: string, id: string) =>
      item(ordinal, { id, runId, type: "command_execution", input: id, exitCode: 0 });
    const answer = (ordinal: number, runId: string, id: string) =>
      item(ordinal, {
        id,
        runId,
        type: "assistant_message",
        messageId: `msg-${id}`,
        text: id,
        streaming: false,
      });
    const present = (
      intervening: Projection.TurnItemFields[] = [],
      watch = false,
      foldBackgroundUpdates = false,
    ) =>
      projectThreadSnapshot(
        {
          ...projection,
          runs: [
            run("run-1", 1, "completed", "msg-user"),
            run("wake-a", 2, "completed", "msg-user"),
            run("other", 3, "completed", "msg-user"),
            ...(watch ? [run("watch", 5, "completed", "msg-user")] : []),
            run(
              "wake-b",
              4,
              working ? "running" : "completed",
              "msg-user",
              working ? { completedAt: null } : {},
            ),
          ],
          visibleTurnItems: [
            ...projection.visibleTurnItems.slice(0, 3),
            child(4, "wake-a"),
            child(5, "wake-b"),
            answer(6, "run-1", "launched"),
            wake(20, "wake-a", "wake-a-notice"),
            item(21, {
              id: "monitor-notice",
              runId: "wake-a",
              type: "notification",
              source: { kind: "monitor" },
              outcome: "completed",
              summary: "monitor-notice",
            }),
            command(22, "wake-a", "read-a"),
            answer(25, "wake-a", "ack-a"),
            ...(watch
              ? [
                  item(28, {
                    id: "watch",
                    runId: "watch",
                    type: "notification",
                    source: { kind: "monitor" },
                    outcome: "completed",
                    summary: "watch",
                  }),
                  answer(29, "watch", "watch-update"),
                ]
              : []),
            ...intervening.map((fields, index) => item(30 + index, fields)),
            wake(40, "wake-b", "wake-b-notice"),
            command(41, "wake-b", "read-b"),
            ...(working ? [] : [answer(45, "wake-b", "summary")]),
          ],
        },
        undefined,
        undefined,
        undefined,
        undefined,
        foldBackgroundUpdates,
      ).rows;
    const shown = (rows: ReadonlyArray<ThreadRow>) =>
      rows.flatMap((row) =>
        row._tag === "TurnFold" ||
        (row._tag === "AssistantMessage" && row.foldId !== null) ||
        (row._tag === "WorkGroup" && row.foldId !== null)
          ? []
          : row._tag === "AssistantMessage"
            ? [row.text]
            : row._tag === "Notification" && row.foldId === null
              ? [row.id]
              : [],
      );
    const rows = present();
    assert.deepStrictEqual(
      rows.filter((row) => row._tag === "TurnFold").map((row) => row.id),
      ["fold:run-1"],
    );
    const visible = shown(rows);
    assert.include(visible.join(" "), "monitor-notice");
    assert.notInclude(visible, "launched");
    if (working) {
      // The wake still answering stays itemized; the reply before it stays in view.
      assert.include(visible, "ack-a");
    } else {
      assert.notInclude(visible, "ack-a");
      assert.include(visible, "summary");
      const separated = shown(
        present([
          {
            id: "question",
            runId: "other",
            type: "user_message",
            messageId: "msg-question",
            inputIntent: "turn_start",
            text: "question",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          {
            id: "unrelated",
            runId: "other",
            type: "assistant_message",
            messageId: "msg-unrelated",
            text: "unrelated",
            streaming: false,
          },
        ]),
      );
      assert.include(separated, "unrelated");
      assert.include(separated, "summary");
    }

    const unfolded = shown(present([], true));
    assert.include(unfolded, "watch");
    assert.include(unfolded, "watch-update");
    // With the Labs toggle on, pull request updates join too, and only replaced ones fold.
    const foldedRows = present([], true, true);
    assert.deepStrictEqual(
      foldedRows.filter((row) => row._tag === "TurnFold").map((row) => row.id),
      ["fold:run-1"],
      "as apps/web (#63592)",
    );
    const folded = shown(foldedRows);
    assert.include(folded, "launched");
    assert.include(folded, working ? "watch-update" : "summary");
    for (const hidden of ["ack-a", "watch", ...(working ? [] : ["watch-update"])]) {
      assert.notInclude(folded, hidden);
    }
  },
);

it("draws subagents one provider turn launched together as one group row", () => {
  const subagent = (ordinal: number, id: string, title: string) =>
    item(ordinal, {
      id,
      type: "subagent",
      subagentId: `node-${id}`,
      driver: "codex",
      providerInstanceId: "codex",
      origin: "provider_native",
      title,
      prompt: title,
      result: null,
      childThreadId: null,
      status: "running",
      providerTurnId: "turn-1",
    });
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "running", "msg-user-1", { completedAt: null })],
    visibleTurnItems: [
      userItem(0, "user-1", "Review it"),
      subagent(1, "sub-1", "Check the tests"),
      subagent(2, "sub-2", "Check the docs"),
    ],
  }).rows;
  const groups = rows.filter((row) => row._tag === "Subagent");
  assert.strictEqual(groups.length, 1);
  assert.deepStrictEqual(
    groups[0]?._tag === "Subagent" ? groups[0].members.map((member) => member.title) : [],
    ["Check the tests", "Check the docs"],
  );
  // apps/web: the Thinking row says the turn waits on its running children.
  const thinking = rows.at(-1);
  assert.strictEqual(thinking?._tag === "Thinking" ? thinking.waitingOn : undefined, 2);
  // apps/web WorkDisclosure: the Working row of a turn that launched agents counts the live ones.
  const working = rows.find((row) => row._tag === "Working");
  assert.strictEqual(working?._tag === "Working" ? working.agents : undefined, 2);
  assert.strictEqual(groups[0]?._tag === "Subagent" ? groups[0].runId : undefined, "run-1");
});

it("keeps a settled turn's small batch of running agents in view, and folds a larger one, as apps/web (#54172)", () => {
  const subagent = (ordinal: number, id: string) =>
    item(ordinal, {
      id,
      type: "subagent",
      subagentId: `node-${id}`,
      driver: "codex",
      providerInstanceId: "codex",
      origin: "provider_native",
      title: id,
      prompt: id,
      result: null,
      childThreadId: null,
      status: "running",
      providerTurnId: "turn-1",
    });
  const settled = (count: number) =>
    projectThreadSnapshot({
      ...projection,
      runs: [run("run-1", 1, "completed", "msg-user-1")],
      visibleTurnItems: [
        userItem(0, "user-1", "Review it"),
        ...Array.from({ length: count }, (_, index) => subagent(index + 1, `sub-${index}`)),
        {
          ...item(count + 1, {
            id: "answer",
            type: "assistant_message",
            messageId: "msg-answer",
            text: "Started them.",
            streaming: false,
          }),
        },
      ],
    }).rows.find((row) => row._tag === "Subagent");
  const small = settled(2);
  assert.strictEqual(small?._tag === "Subagent" ? small.foldId : undefined, null);
  const large = settled(4);
  assert.notStrictEqual(large?._tag === "Subagent" ? large.foldId : null, null);
});

it("names a model divider's models from the catalog, by slug without one", () => {
  const models = {
    kind: "switch" as const,
    from: [{ model: "gpt-5", instanceId: "", effort: "high" }],
    to: { model: "gpt-5-mini", instanceId: "", effort: "" },
  };
  assert.strictEqual(
    dividerModelText(models, { "gpt-5": "GPT-5", "gpt-5-mini": "GPT-5 mini" }),
    "GPT-5 high → GPT-5 mini",
  );
  assert.strictEqual(dividerModelText(models, {}), "gpt-5 high → gpt-5-mini");
});

it("names a starting run by its provider instance's name, as apps/web (#53774)", () => {
  const rows = projectThreadSnapshot(
    {
      ...projection,
      runs: [run("run-1", 1, "running", "msg-user-1", { completedAt: null })],
      providerSessions: [
        Projection.providerSession({
          driver: "codex",
          providerInstanceId: "devReplay",
          startupPhase: "mcp",
        }),
      ],
      visibleTurnItems: [userItem(0, "user-1", "Hello")],
    },
    undefined,
    "showAll",
    undefined,
    [
      {
        instanceId: ProviderInstanceId.make("devReplay"),
        driver: ProviderDriverKind.make("codex"),
        displayName: "Work Codex",
      },
    ],
  ).rows;
  const thinking = rows.at(-1);
  assert.strictEqual(
    thinking?._tag === "Thinking" && thinking.starting !== undefined
      ? messagesFor(undefined)(thinking.starting.label)
      : undefined,
    "Starting Work Codex MCP servers",
  );
});

it("reports each provider session's pending startup, as apps/web pendingProviderStartup (#53774)", () => {
  const { meta } = projectThreadSnapshot({
    ...projection,
    providerSessions: [
      Projection.providerSession({
        driver: "codex",
        providerInstanceId: "devReplay",
        startupPhase: "mcp",
      }),
    ],
  });
  assert.deepStrictEqual(meta.providerStartups, { devReplay: { phase: "mcp" } });
});

it("finds the thread a t3_thread_read call read, and how it went", () => {
  const rows = projectThreadSnapshot({
    ...projection,
    visibleTurnItems: [
      userItem(0, "user-1", "Read the other thread"),
      item(1, {
        id: "read-1",
        type: "dynamic_tool",
        toolName: "t3_thread_read",
        input: { threadId: "thread-other" },
        output: null,
      }),
      item(2, {
        id: "answer-1",
        type: "assistant_message",
        messageId: "msg-answer",
        text: "Done",
        streaming: false,
      }),
    ],
  }).rows;
  const entry = rows.flatMap((row) => (row._tag === "WorkGroup" ? row.entries : []))[0];
  const environmentId = EnvironmentId.make("env-1");
  assert.deepStrictEqual(entry && workEntryThreadRead(entry, environmentId, false), {
    environmentId,
    threadId: ThreadId.make("thread-other"),
    title: null,
    status: "completed",
  });
});

it("an agent's waiting request to move the thread carries what the card answers it with", () => {
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [],
    messages: [],
    visibleTurnItems: [
      item(0, {
        id: "handoff-request-1",
        type: "handoff_request",
        status: "completed",
        environmentId: EnvironmentId.make("env-studio"),
        label: "Studio",
        handoffStatus: "pending",
      }),
    ],
  }).rows;
  const row = rows.find((candidate) => candidate._tag === "HandoffRequest");
  assert.deepStrictEqual(row?._tag === "HandoffRequest" ? row.pending : undefined, {
    threadId: ThreadId.make("thread-1"),
    itemId: TurnItemId.make("handoff-request-1"),
    environmentId: EnvironmentId.make("env-studio"),
    projectId: null,
  });
});

it("locks the model picker to a started thread's provider unless its session can hand off", () => {
  const withSession = (supportsProviderSwitchingViaHandoff: boolean) => {
    const session = Projection.providerSession();
    return projectThreadSnapshot({
      ...projection,
      providerSessions: [
        Projection.providerSession({
          capabilities: {
            ...session.capabilities,
            sessions: { ...session.capabilities.sessions, supportsProviderSwitchingViaHandoff },
          },
        }),
      ],
    }).meta.lockedProvider;
  };
  assert.strictEqual(withSession(false), ProviderInstanceId.make("devReplay"));
  assert.isNull(withSession(true));
});

it("says a provider lock waits for the worktree while its run prepares one, as apps/web", () => {
  const preparing = (type: "worktree" | "root") =>
    projectThreadSnapshot({
      ...projection,
      runs: [
        run("run-1", 1, "preparing", "msg-user", {
          workspacePreparation: type === "worktree" ? { type, baseRef: "main" } : { type: "root" },
        }),
      ],
    }).meta.providerSwitchAwaitsWorktree;
  assert.isTrue(preparing("worktree"));
  assert.isUndefined(preparing("root"));
});

it("marks a provider workflow thread's script message for the opening block", () => {
  const script = "// plan\nexport const meta = { name: 'audit' }";
  const snapshot = projectThreadSnapshot({
    ...projection,
    thread: Projection.appThread("thread-1", {
      creationSource: "provider",
      lineage: {
        rootThreadId: "thread-parent",
        parentThreadId: "thread-parent",
        relationshipToParent: "subagent",
      },
    }),
    messages: [message("msg-script", "run-1", script)],
  });
  assert.deepStrictEqual(snapshot.meta.workflowOpening, {
    parentThreadId: ThreadId.make("thread-parent"),
    messageId: "msg-script",
    script,
  });
});

it("hides the tool calls the setting names, keeping a deferred turn's anchor for its fold (#48522)", () => {
  const turn = {
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user")],
    visibleTurnItems: [
      projection.visibleTurnItems[0]!,
      item(1, {
        id: "cmd-anchor",
        type: "command_execution",
        input: "vp test run",
        output: "",
        exitCode: 0,
        deferredWork: { cursor: "cursor-1", itemCount: 160, lastOrdinal: 161, deferredTurn: true },
      }),
      item(2, { id: "cmd-ok", type: "command_execution", input: "ls", output: "", exitCode: 0 }),
      item(3, {
        id: "cmd-failed",
        type: "command_execution",
        status: "failed",
        input: "cat missing",
        output: "",
        exitCode: 1,
      }),
      item(162, {
        id: "answer-1",
        type: "assistant_message",
        messageId: "msg-answer",
        text: "Done.",
        streaming: false,
      }),
    ],
  };
  const shown = (visibility: "showAll" | "hideSuccessful" | "hideAll") => {
    const rows = projectThreadSnapshot(turn, undefined, visibility).rows;
    const fold = rows.find((row) => row._tag === "TurnFold");
    return {
      deferred: fold?._tag === "TurnFold" ? fold.deferredWork.map(String) : [],
      work: rows.flatMap((row) =>
        row._tag === "WorkGroup" ? row.entries.map((entry) => entry.id) : [],
      ),
    };
  };
  assert.deepStrictEqual(shown("showAll"), {
    deferred: ["cmd-anchor"],
    work: ["cmd-anchor", "cmd-ok", "cmd-failed"],
  });
  assert.deepStrictEqual(shown("hideSuccessful"), {
    deferred: ["cmd-anchor"],
    work: ["cmd-failed"],
  });
  assert.deepStrictEqual(shown("hideAll"), { deferred: ["cmd-anchor"], work: [] });
});

it("zen shows final answers only, folds no turn, and drops the working row once the answer lands (#30000)", () => {
  const reply = (ordinal: number, id: string, text: string, runId: string) =>
    item(ordinal, {
      id,
      runId,
      type: "assistant_message",
      messageId: `msg-${id}`,
      text,
      streaming: false,
    });
  const turns = (providerTurn: "running" | "completed") => ({
    ...projection,
    runs: [
      run("run-1", 1, "completed", "msg-user-1"),
      run("run-2", 2, "running", "msg-user-2", {
        completedAt: null,
        activeAttemptId: "attempt-2",
      }),
    ],
    providerTurns: [
      decodeProviderTurn({
        id: "provider-turn-2",
        providerThreadId: "provider-thread-1",
        nodeId: "node-2",
        runAttemptId: "attempt-2",
        nativeTurnRef: null,
        ordinal: 1,
        status: providerTurn,
        startedAt: at(4),
        completedAt: providerTurn === "running" ? null : at(9),
      }),
    ],
    visibleTurnItems: [
      userItem(0, "user-1", "Add clamp"),
      item(1, { id: "cmd-1", type: "command_execution", input: "ls", output: "", exitCode: 0 }),
      reply(2, "interim-1", "Looking at the files.", "run-1"),
      reply(3, "answer-1", "Added clamp.", "run-1"),
      item(4, {
        id: "user-2",
        runId: "run-2",
        type: "user_message",
        messageId: "msg-user-2",
        inputIntent: "turn_start",
        text: "Now test it",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      }),
      item(5, {
        id: "think-2",
        runId: "run-2",
        type: "reasoning",
        text: "Planning the tests\nthen running them",
        streaming: false,
      }),
      item(6, {
        id: "cmd-2",
        runId: "run-2",
        type: "command_execution",
        input: "vp test",
        output: "",
        exitCode: 0,
      }),
      reply(7, "answer-2", "Tests pass.", "run-2"),
    ],
  });
  const ids = (rows: ReadonlyArray<ThreadRow>) =>
    rows.map((row) => (row._tag === "Working" || row._tag === "Thinking" ? row._tag : row.id));

  // The running turn's reply waits for it to end; its latest line reads in the Thinking row.
  const running = projectThreadSnapshot(turns("running"), undefined, "zen").rows;
  assert.deepStrictEqual(ids(running), ["user-1", "answer-1", "user-2", "Working", "Thinking"]);
  const thinking = running.at(-1);
  assert.strictEqual(thinking?._tag === "Thinking" ? thinking.preview : null, "Tests pass.");
  assert.deepStrictEqual(
    ids(projectThreadSnapshot(turns("running"), undefined, "zen", "msg-interim-1").rows),
    ["user-1", "interim-1", "answer-1", "user-2", "Working", "Thinking"],
  );

  // Once the provider turn ends, its answer shows and nothing reads as working.
  assert.deepStrictEqual(ids(projectThreadSnapshot(turns("completed"), undefined, "zen").rows), [
    "user-1",
    "answer-1",
    "user-2",
    "answer-2",
  ]);
  // Other settings fold the settled turn and preview nothing.
  const all = projectThreadSnapshot(turns("running"), undefined, "showAll").rows;
  assert.isTrue(all.some((row) => row._tag === "TurnFold"));
  assert.isFalse(all.some((row) => row._tag === "Thinking" && row.preview !== undefined));
});

it("an old server's thread detail follows the tool call setting too", () => {
  const detail = (status: "idle" | "running") => ({
    threadId: ThreadId.make("thread-1"),
    title: "Old server",
    status,
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default" as const,
    runtimeMode: "full-access" as const,
    branch: null,
    items: [
      { _tag: "UserMessage" as const, id: TurnItemId.make("u1"), text: "Fix it", createdAt: "" },
      {
        _tag: "CommandExecution" as const,
        id: TurnItemId.make("ok"),
        input: "ls",
        output: "",
        exitCode: 0,
        status: "completed" as const,
      },
      {
        _tag: "CommandExecution" as const,
        id: TurnItemId.make("bad"),
        input: "cat missing",
        output: "",
        exitCode: 1,
        status: "completed" as const,
      },
      {
        _tag: "AssistantMessage" as const,
        id: TurnItemId.make("interim"),
        text: "Looking.",
        streaming: false,
        createdAt: "",
      },
      {
        _tag: "AssistantMessage" as const,
        id: TurnItemId.make("answer"),
        text: "Fixed.",
        streaming: false,
        createdAt: "",
      },
    ],
  });
  const shown = (
    visibility: "showAll" | "hideSuccessful" | "hideAll" | "zen",
    status = "idle" as "idle" | "running",
  ) =>
    snapshotFromDetail(detail(status), visibility).rows.flatMap((row) =>
      row._tag === "WorkGroup" ? row.entries.map((entry) => entry.id) : [row.id],
    );
  assert.deepStrictEqual(shown("showAll"), ["u1", "ok", "bad", "interim", "answer"]);
  assert.deepStrictEqual(shown("hideSuccessful"), ["u1", "bad", "interim", "answer"]);
  assert.deepStrictEqual(shown("hideAll"), ["u1", "interim", "answer"]);
  assert.deepStrictEqual(shown("zen"), ["u1", "answer"]);
  assert.deepStrictEqual(shown("zen", "running"), ["u1", "working:thread-1"]);
});

it("a rewound turn's context usage no longer fills the context meter (#50794)", () => {
  const usage = (status: "completed" | "rolled_back") =>
    projectThreadSnapshot({
      ...projection,
      runs: [run("run-1", 1, status, "msg-user")],
      attempts: [attempt("attempt-1", 1, "running")],
      providerTurns: [
        decodeProviderTurn({
          id: "provider-turn-1",
          providerThreadId: "provider-thread-1",
          nodeId: "node-1",
          runAttemptId: "attempt-1",
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: at(1),
          completedAt: at(2),
          tokenUsage: {
            usedTokens: 120_000,
            maxTokens: 200_000,
            updatedAt: "2026-01-01T00:00:02.000Z",
          },
        }),
      ],
    }).meta.contextUsage?.usedTokens ?? null;
  assert.strictEqual(usage("completed"), 120_000);
  assert.isNull(usage("rolled_back"));
});

it("names a command by the provider's description, as apps/web (#57448)", () => {
  const snapshot = (status: "running" | "completed") =>
    projectThreadSnapshot({
      ...projection,
      runs: [run("run-1", 1, status, "msg-user")],
      visibleTurnItems: [
        item(0, {
          id: "cmd-1",
          type: "command_execution",
          input: "vp test run src",
          description: "Run the unit tests",
          status,
        }),
      ],
    }).rows.find((row) => row._tag === "WorkGroup");
  const live = snapshot("running");
  assert(live?._tag === "WorkGroup");
  assert.strictEqual(
    liveWorkEntryLabel(live.entries[0]!, mSource, "", true),
    "Running · Run the unit tests",
  );
  const done = snapshot("completed");
  assert(done?._tag === "WorkGroup");
  assert.strictEqual(workEntryLabel(done.entries[0]!, mSource), "Run the unit tests");
});

it("says whether a lone file change created or edited its file, as apps/web (#57460)", () => {
  const label = (operation: "create" | "edit", status: "completed" | "running") => {
    const snapshot = projectThreadSnapshot({
      ...projection,
      runs: [run("run-1", 1, "completed", "msg-user")],
      visibleTurnItems: [
        item(0, {
          id: "change-1",
          type: "file_change",
          status,
          fileName: "/repos/acme-widgets/src/math.ts",
          operation,
          diffStr: "@@ -0,0 +1 @@\n+a\n",
        }),
      ],
    });
    const group = snapshot.rows.find((row) => row._tag === "WorkGroup");
    assert(group?._tag === "WorkGroup");
    const [entry] = group.entries;
    assert(entry !== undefined);
    return workEntryLabel(entry, mSource, "/repos/acme-widgets");
  };
  assert.strictEqual(label("create", "completed"), "Created acme-widgets/src/math.ts");
  assert.strictEqual(label("edit", "completed"), "Edited acme-widgets/src/math.ts");
  assert.strictEqual(label("create", "running"), "Creating acme-widgets/src/math.ts");
});

it("a group whose edits all failed or were declined changed no files, as apps/web (#66250)", () => {
  const edit = (ordinal: number, file: string, status: "failed" | "cancelled") =>
    item(ordinal, {
      id: `change-${file}`,
      type: "file_change",
      status,
      ...(status === "cancelled" ? { toolNonExecutionKind: "declined" } : {}),
      fileName: `/repos/acme-widgets/src/${file}`,
      operation: "edit",
      diffStr: "@@ -1 +1 @@\n-a\n+b\n",
    });
  const snapshot = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "completed", "msg-user")],
    visibleTurnItems: [edit(0, "a.ts", "failed"), edit(1, "b.ts", "cancelled")],
  });
  const group = snapshot.rows.find((row) => row._tag === "WorkGroup");
  assert(group?._tag === "WorkGroup");
  assert.strictEqual(group.summary, "Tried to change 2 files");
});

it("lists a rewound turn's file edits, whose diff the panel closes (#51487)", () => {
  const edit = item(1, {
    id: "edit-1",
    type: "file_change",
    fileName: "src/math.ts",
    diffStr: "@@ -1 +1,2 @@\n a\n+b\n",
  }).item;
  const rewound = (status: "completed" | "rolled_back") =>
    projectThreadSnapshot({
      ...projection,
      runs: [run("run-1", 1, status, "msg-user")],
      turnItems: [edit],
    }).meta.rewoundEdits;
  assert.deepStrictEqual(rewound("completed"), []);
  assert.deepStrictEqual(rewound("rolled_back"), ["edit-1"]);
});

it("names the model a pending handoff leaves, and none while a /clear fresh run starts", () => {
  // apps/web resolvePendingHandoff: the latest started run's model, until a fresh run waits.
  assert.deepStrictEqual(projectThreadSnapshot(projection).meta.pendingHandoffSource, {
    instanceId: "devReplay",
    model: "showcase",
  });
  const fresh = {
    ...projection,
    runs: [
      run("run-1", 1, "completed", "msg-user"),
      run("run-2", 2, "queued", "msg-queued", { freshContext: true }),
    ],
  };
  assert.isNull(projectThreadSnapshot(fresh).meta.pendingHandoffSource);
});

it("counts follow-ups queued to one linked-environment thread as one subagent (#58724)", () => {
  const remoteChild = { environmentId: "linked", threadId: "remote-thread", label: "Linked" };
  const subagent = (ordinal: number, id: string, status: "running" | "pending", remote: boolean) =>
    item(ordinal, {
      id,
      type: "subagent",
      subagentId: `node-${id}`,
      driver: "codex",
      providerInstanceId: "codex",
      origin: "app_owned",
      title: id,
      prompt: id,
      result: null,
      childThreadId: null,
      status,
      providerTurnId: "turn-1",
      ...(remote ? { remoteChild } : {}),
    });
  const rows = projectThreadSnapshot({
    ...projection,
    runs: [run("run-1", 1, "running", "msg-user-1", { completedAt: null })],
    visibleTurnItems: [
      userItem(0, "user-1", "Review it"),
      subagent(1, "local", "running", false),
      subagent(2, "follow-up-1", "running", true),
      subagent(3, "follow-up-2", "pending", true),
    ],
  }).rows;
  const thinking = rows.at(-1);
  assert.strictEqual(thinking?._tag === "Thinking" ? thinking.waitingOn : undefined, 2);
  const working = rows.find((row) => row._tag === "Working");
  assert.strictEqual(working?._tag === "Working" ? working.agents : undefined, 2);
});

it("forks the last completed reply, loading history first where it may be missing, as apps/web (#56335)", () => {
  const reply = (ordinal: number, id: string, fields: Partial<Projection.TurnItemFields> = {}) =>
    item(ordinal, {
      id,
      type: "assistant_message",
      messageId: `msg-${id}`,
      text: id,
      streaming: false,
      ...fields,
    } as Projection.TurnItemFields);
  const withItems = (visibleTurnItems: typeof projection.visibleTurnItems) => ({
    ...projection,
    visibleTurnItems,
  });
  const latest = withItems([
    reply(1, "older", { runId: "run-older" } as Partial<Projection.TurnItemFields>),
    reply(2, "newest", { runId: "run-newest" } as Partial<Projection.TurnItemFields>),
    reply(3, "streaming", {
      status: "running",
      streaming: true,
    } as Partial<Projection.TurnItemFields>),
  ]);
  assert.deepStrictEqual(latestForkTarget(latest, [], false), {
    _tag: "run",
    sourceThreadId: ThreadId.make("thread-1"),
    runId: RunId.make("run-newest"),
  });
  // No reply loaded yet: the next older page, and nothing to fork once history runs out.
  const none = withItems([]);
  assert.deepStrictEqual(latestForkTarget(none, [], true), { _tag: "load", cursor: "start:" });
  assert.strictEqual(latestForkTarget(none, [], false), null);
  // A reply above a jump's seam may not be the newest: the gap loads first.
  assert.deepStrictEqual(latestForkTarget(latest, [{ seamItemId: "seam", ordinal: 5 }], false), {
    _tag: "load",
    cursor: "gap:seam",
    gapSeamItemId: "seam",
  });
  // A newer run still working has no reply of its own yet, so nothing forks.
  const working = { ...latest, runs: [run("run-next", 4, "running", "msg-next")] };
  assert.strictEqual(latestForkTarget(working, [], false), null);
});
