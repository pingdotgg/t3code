import {
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  ProviderAdapterOpenSessionError,
  ProviderAdapterProtocolError,
  ProviderAdapterTurnStartError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { AcpProcessExitedError, AcpSpawnError } from "effect-acp/errors";
import { CodexAppServerProcessExitedError } from "effect-codex-app-server/errors";
import { expect, it } from "vite-plus/test";

import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { KinConnectionsToolkit } from "../connections/mcp.ts";
import { KinDocumentToolkit } from "../gendocs/mcp.ts";
import { KinLeadToolkit } from "../lead/mcp/tools.ts";
import { KinPictureToolkit } from "../pictures/mcp.ts";
import { KinPulseToolkit } from "../pulse/mcp.ts";
import { KinSalesToolkit } from "../sales/mcp.ts";
import { KinSocialToolkit } from "../social/mcp.ts";
import { KinBillToolkit } from "../work/mcp/billTools.ts";
import { KinDocsToolkit } from "../work/mcp/docTools.ts";
import { KinStatementToolkit } from "../work/mcp/statementTools.ts";
import { KinWorkToolkit } from "../work/mcp/tools.ts";
import {
  classifySegment,
  PHASE_LABELS,
  setupFailure,
  setupFailureIn,
  toolLabel,
  uniqueParagraphs,
} from "./classify.ts";

const call = (toolName: string) =>
  toolLabel({ type: "dynamic_tool", toolName: `mcp__kin__${toolName}` } as OrchestrationV2TurnItem);

it("gives every lead tool a status a person would say, never Kin's own vocabulary", () => {
  const silent = ["kin_send", "kin_skip", "kin_react", "kin_journal"];
  const labels: Array<readonly [string, string | null]> = Object.keys(KinLeadToolkit.tools).map(
    (name) => [name, call(name)] as const,
  );
  expect(labels.filter(([, label]) => label === null).map(([name]) => name)).toEqual(silent);
  // A tool the table forgot reads as the generic line: add its own words instead.
  expect(labels.filter(([, label]) => label === PHASE_LABELS.tool)).toEqual([]);
  const work = [
    KinWorkToolkit,
    KinDocsToolkit,
    KinBillToolkit,
    KinStatementToolkit,
    KinDocumentToolkit,
    KinSalesToolkit,
    KinSocialToolkit,
    KinConnectionsToolkit,
    KinPulseToolkit,
    KinPictureToolkit,
  ].flatMap((toolkit) => Object.keys(toolkit.tools).map((name) => [name, call(name)] as const));
  expect(work.filter(([, label]) => label === PHASE_LABELS.tool)).toEqual([]);
  labels.push(...work);
  for (const label of [...labels.map(([, label]) => label ?? ""), ...Object.values(PHASE_LABELS)])
    expect(label).not.toMatch(/memory|tool|level|worker|wake|queue|defer|widget|kin_|_/i);
  expect(call("kin_hand_off")).toBe("Passing this on");
  const app = (tool: string) =>
    toolLabel({
      type: "dynamic_tool",
      toolName: "mcp__kin__kin_connection_call",
      input: { connection: "google", tool },
    } as OrchestrationV2TurnItem);
  expect([
    app("mail_read_thread"),
    app("mail_send"),
    app("calendar_list_events"),
    app("x"),
  ]).toEqual([
    "Reading mail",
    "Writing an email",
    "Checking the calendar",
    "Using a connected app",
  ]);
  expect(toolLabel({ type: "command_execution", title: "ls" } as OrchestrationV2TurnItem)).toBe(
    "Working in a terminal",
  );
  expect(call("something_new")).toBe(PHASE_LABELS.tool);
});

it("keeps short text before the question card only when a person started the turn", () => {
  const answer = "The inventory is ready. We can ship the first batch today.";
  expect(classifySegment(answer, "ask", true)).toBe("post");
  expect(classifySegment(answer, "ask", false)).toBe("note");
  expect(classifySegment(answer, "tool", true)).toBe("note");
});

it.each(["silent", "(no reply needed)"])("classifies %s as reply text", (body) => {
  expect(classifySegment(body, "end")).toBe("post");
});

it("leaves blank lines and repeated text inside fenced code intact", () => {
  const code = "```text\nPickup is at noon.\n\nPickup is at noon.\n```";
  expect(
    uniqueParagraphs(`Pickup is at noon.\n\n${code}\n\nPickup is  at noon.\n\nBring the labels.`),
  ).toBe(`Pickup is at noon.\n\n${code}\n\nBring the labels.`);
});

it("treats only sign-in, account access and unknown model failures as ones no retry fixes", () => {
  const of = (code: string | null, failureClass = "provider_error" as const) =>
    setupFailure({ class: failureClass, message: "Failed.", code, retryable: null });
  expect(of("authentication_failed")).toBe("signin");
  expect(of("api_error_401")).toBe("signin");
  expect(of("api_error_403")).toBe("access");
  expect(
    setupFailure({ class: "permission_error", message: "No.", code: null, retryable: null }),
  ).toBe("access");
  // QA Q3: a model the provider doesn't know is set up wrong, not a passing failure.
  const said = (code: string, message: string) =>
    setupFailure({ class: "provider_error", message, code, retryable: null });
  expect(said("api_error_400", "API Error: 400 unknown provider for model claude-x")).toBe("model");
  expect(said("api_error_404", 'API Error: 404 {"error":{"message":"model: claude-x"}}')).toBe(
    "model",
  );
  expect(said("api_error_400", "API Error: 400 prompt is too long")).toBeNull();
  expect(
    said(
      "",
      "The provider could not start this turn: the provider program exited before the turn started. Retry the turn.",
    ),
  ).toBe("program");
  expect(of("api_error_529")).toBeNull();
  expect(of(null)).toBeNull();
});

it("counts only a sign-in failure that ended the run, not a retry it recovered from", () => {
  const runId = RunId.make("run");
  const error = (status: "failed" | "completed") =>
    ({
      type: "error",
      runId,
      status,
      failure: { class: "provider_error", message: "No.", code: "api_error_401", retryable: null },
    }) as OrchestrationV2TurnItem;
  const projection = (status: "failed" | "completed") =>
    ({ runs: [{ id: runId, ordinal: 1 }], turnItems: [error(status)] }) as unknown as Pick<
      OrchestrationV2ThreadProjection,
      "runs" | "turnItems"
    >;
  expect(setupFailureIn(projection("failed"), runId)).toBe("signin");
  expect(setupFailureIn(projection("completed"), runId)).toBeNull();
});

const startFailure = (driver: ProviderDriverKind, cause: unknown) =>
  new ProviderAdapterTurnStartError({
    driver,
    threadId: ThreadId.make("thread"),
    providerThreadId: ProviderThreadId.make("provider-thread"),
    runId: RunId.make("run"),
    cause,
  });

const openFailure = (driver: string, cause: unknown) =>
  new ProviderAdapterOpenSessionError({
    driver: ProviderDriverKind.make(driver),
    providerSessionId: ProviderSessionId.make("provider-session"),
    cause,
  });

const claudeQueryExited = () =>
  startFailure(
    CLAUDE_PROVIDER,
    new ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
      reason: "process_start_failed",
    }),
  );

it("recognizes a Claude query that exits before the turn attaches", () => {
  const classify = (cause: unknown) =>
    setupFailure(makeProviderFailure({ cause, class: "provider_error" }));
  expect(
    classify(startFailure(CLAUDE_PROVIDER, new Error("Unrelated provider turn error."))),
  ).toBeNull();
  expect(
    setupFailure(
      makeProviderFailure({
        code: "process_exited_nonzero",
        class: "transport_error",
        message: "Claude Code process exited with code 1.",
      }),
    ),
  ).toBeNull();
  expect(classify(claudeQueryExited())).toBe("program");
});

it.each([
  ["Claude pre-attach query exit", claudeQueryExited()],
  ["Codex session exit", openFailure("codex", new CodexAppServerProcessExitedError({ code: 1 }))],
  ["ACP session exit", openFailure("acpRegistry", new AcpProcessExitedError({ code: 1 }))],
  [
    "ACP spawn failure",
    openFailure("acpRegistry", new AcpSpawnError({ cause: new Error("ENOENT") })),
  ],
] as const)("keeps the program notice for %s", (_name, cause) => {
  expect(setupFailure(makeProviderFailure({ cause, class: "provider_error" }))).toBe("program");
});
