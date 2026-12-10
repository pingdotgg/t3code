import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  NodeId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CodexCliSessions from "../vanator/codexCli/CodexCliSessions.ts";
import * as DesktopActions from "../vanator/desktop/DesktopActions.ts";
import * as DesktopRuntime from "../vanator/desktop/DesktopRuntime.ts";
import { DesktopRuntimeError } from "../vanator/desktop/DesktopRuntimeError.ts";
import * as PolicyCheckpoint from "../vanator/policy/PolicyCheckpoint.ts";
import * as VanatorStore from "../vanator/policy/VanatorStore.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const ENV_ID = EnvironmentId.make("env-desktop-test");
const isInvalidParams = Schema.is(McpSchema.InvalidParams);
const THREAD_ID = ThreadId.make("thread-desktop-test");
const RUN_ID = RunId.make("run-desktop-test");
const NODE_ID = NodeId.make("node-desktop-test");
const PROVIDER_ID = ProviderInstanceId.make("codex");

const invocation = (options?: {
  readonly capabilities?: ReadonlyArray<McpInvocationContext.McpCapability>;
  readonly subagent?: boolean;
  readonly outsideClient?: boolean;
  readonly providerInstanceId?: ProviderInstanceId;
}): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENV_ID,
  requestNamespace: "provider-session-desktop-test",
  thread: options?.outsideClient
    ? undefined
    : {
        threadId: THREAD_ID,
        providerSessionId: "provider-session-desktop-test",
        providerInstanceId: options?.providerInstanceId ?? PROVIDER_ID,
        ...(options?.subagent ? { subagent: true } : {}),
      },
  client: options?.outsideClient
    ? { sessionId: "outside-1", label: "CLI", access: "full-access" }
    : undefined,
  capabilities: new Set(options?.capabilities ?? ["desktop"]),
  issuedAt: 1,
});

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function jsonToolResult(payload: unknown) {
  return new McpSchema.CallToolResult({
    isError: false,
    content: [{ type: "text", text: JSON.stringify(payload) }],
  });
}

function makeHarness(options?: {
  readonly allowAuthorize?: (
    input: PolicyCheckpoint.AuthorizeInput,
  ) => PolicyCheckpoint.AuthorizeResult;
  readonly resolveApp?: (name: string) => unknown;
  readonly resolveTarget?: (args: Record<string, unknown>, callIndex: number) => unknown;
  readonly resolveTargetEffect?: (
    args: Record<string, unknown>,
    callIndex: number,
  ) => Effect.Effect<McpSchema.CallToolResult, DesktopRuntimeError>;
  readonly callToolEffect?: (input: {
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }) => Effect.Effect<McpSchema.CallToolResult, DesktopRuntimeError>;
  readonly activeRuns?: ReadonlyArray<{
    readonly id: RunId;
    readonly status: "running" | "completed";
    readonly rootNodeId: NodeId | null;
    readonly providerInstanceId: ProviderInstanceId;
    readonly startedAt?: DateTime.Utc | null;
  }>;
  readonly includeToolSearch?: boolean;
  readonly disableDesktopDuringAuthorize?: boolean;
  readonly endRunDuringAuthorize?: boolean;
  readonly forceStopGate?: Effect.Effect<void>;
  readonly threadRecordsGate?: Effect.Effect<void>;
}) {
  return Effect.gen(function* () {
    const events = yield* Ref.make<Array<string>>([]);
    const authorizedInputs = yield* Ref.make<Array<PolicyCheckpoint.AuthorizeInput>>([]);
    const runtimeCalls = yield* Ref.make<
      Array<{ readonly name: string; readonly arguments: Record<string, unknown> }>
    >([]);
    const auditedRows = yield* Ref.make<Array<VanatorStore.AppendDesktopActionInput>>([]);
    const targetCallCount = yield* Ref.make(0);
    const desktopEnabled = yield* Ref.make(true);
    const forceStopCalls = yield* Ref.make(0);
    const interruptedThreads = yield* Ref.make<
      Array<ThreadManagementService.ThreadManagementInterruptInput>
    >([]);
    const runsRef = yield* Ref.make(
      options?.activeRuns ?? [
        {
          id: RUN_ID,
          status: "running" as const,
          rootNodeId: NODE_ID,
          providerInstanceId: PROVIDER_ID,
        },
      ],
    );

    const defaultPoint = (loc: readonly [number, number] = [100, 200]) => ({
      loc: [loc[0], loc[1]],
      process: "notepad.exe",
      window_title: "Untitled - Notepad",
      element_name: "Text Editor",
      control_type: "DocumentControl",
      is_password: false,
    });

    const runtimeLayer = Layer.mock(DesktopRuntime.DesktopRuntime)({
      status: Effect.succeed({ state: "running" as const, pid: 777 }),
      start: Ref.update(events, (list) => [...list, "start"]),
      forceStop: (options?.forceStopGate ?? Effect.void).pipe(
        Effect.andThen(Ref.update(forceStopCalls, (count) => count + 1)),
      ),
      callTool: (input) =>
        Effect.gen(function* () {
          if (input.name === "VanatorResolveApp") {
            const name = String(input.arguments.name ?? "");
            const payload = options?.resolveApp
              ? options.resolveApp(name)
              : {
                  query: name,
                  exact: {
                    name: "Notepad",
                    app_id: "C:\\Windows\\System32\\notepad.exe",
                    executable: "C:\\Windows\\System32\\notepad.exe",
                  },
                  ambiguous: false,
                  closest: {
                    name: "Notepad",
                    app_id: "C:\\Windows\\System32\\notepad.exe",
                  },
                };
            return jsonToolResult(payload);
          }
          if (input.name === "VanatorResolveTarget") {
            const index = yield* Ref.getAndUpdate(targetCallCount, (n) => n + 1);
            if (options?.resolveTargetEffect) {
              return yield* options.resolveTargetEffect(input.arguments, index);
            }
            if (options?.resolveTarget) {
              return jsonToolResult(options.resolveTarget(input.arguments, index));
            }
            const args = input.arguments;
            const points: Array<ReturnType<typeof defaultPoint>> = [];
            if (Array.isArray(args.loc) && args.loc.length === 2) {
              points.push(defaultPoint([Number(args.loc[0]), Number(args.loc[1])]));
            } else if (typeof args.label === "number") {
              points.push(defaultPoint([args.label * 10, args.label * 20]));
            } else if (Array.isArray(args.locs)) {
              for (const loc of args.locs) {
                if (Array.isArray(loc) && loc.length === 2) {
                  points.push(defaultPoint([Number(loc[0]), Number(loc[1])]));
                }
              }
            } else if (Array.isArray(args.labels)) {
              for (const label of args.labels) {
                points.push(defaultPoint([Number(label) * 10, Number(label) * 20]));
              }
            }
            return jsonToolResult({
              foreground: {
                process: "notepad.exe",
                title: "Untitled - Notepad",
                handle: 9001,
              },
              points,
              window:
                typeof args.window_name === "string"
                  ? {
                      title: `${args.window_name} - Window`,
                      process: "notepad.exe",
                      handle: 9001,
                    }
                  : null,
            });
          }

          yield* Ref.update(events, (list) => [...list, `callTool:${input.name}`]);
          yield* Ref.update(runtimeCalls, (list) => [...list, input]);
          if (options?.callToolEffect) {
            return yield* options.callToolEffect(input);
          }
          if (
            input.name === "Screenshot" ||
            (input.name === "Snapshot" && input.arguments.use_vision)
          ) {
            return new McpSchema.CallToolResult({
              isError: false,
              content: [
                { type: "text", text: `Captured ${input.name}` },
                { type: "image", mimeType: "image/png", data: PNG_BYTES },
              ],
            });
          }
          return new McpSchema.CallToolResult({
            isError: false,
            content: [{ type: "text", text: `Executed ${input.name}` }],
          });
        }),
    });

    const checkpointLayer = Layer.mock(PolicyCheckpoint.PolicyCheckpoint)({
      authorize: (input) =>
        Effect.gen(function* () {
          yield* Ref.update(events, (list) => [...list, `authorize:${input.tool}`]);
          yield* Ref.update(authorizedInputs, (list) => [...list, input]);
          if (options?.disableDesktopDuringAuthorize) yield* Ref.set(desktopEnabled, false);
          if (options?.endRunDuringAuthorize) {
            yield* Ref.update(runsRef, (runs) =>
              runs.map((run) => ({ ...run, status: "completed" as const })),
            );
          }
          return options?.allowAuthorize
            ? options.allowAuthorize(input)
            : { allowed: true, reason: "Allowed in test." };
        }),
    });

    const storeLayer = Layer.mock(VanatorStore.VanatorStore)({
      getLevel: () => Effect.succeed("write" as const),
      appendAction: (row) =>
        Ref.update(auditedRows, (list) => [...list, row]).pipe(Effect.as({} as never)),
    });

    const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Ref.get(desktopEnabled).pipe(
        Effect.map((enabled) => ({
          ...DEFAULT_SERVER_SETTINGS,
          enableAgentDesktopAccess: enabled,
        })),
      ),
    });

    const threadsLayer = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (id) =>
        Ref.get(runsRef).pipe(
          Effect.map((runs) => ({
            ...McpToolAccessTestkit.liveThreadShell(id, {
              activeRunId: runs.find((r) => r.status === "running")?.id ?? null,
            }),
            providerInstanceId: PROVIDER_ID,
          })),
        ),
      getThreadRecords: () =>
        (options?.threadRecordsGate ?? Effect.void).pipe(
          Effect.andThen(Ref.get(runsRef)),
          Effect.map((runs) => ({ runs }) as never),
        ),
      interruptThread: (input) =>
        Ref.update(interruptedThreads, (list) => [...list, input]).pipe(
          Effect.as({ type: "interrupt_requested" } as never),
        ),
    });

    const registration = options?.includeToolSearch
      ? Layer.mergeAll(McpHttpServer.layerDesktopToolkit, McpHttpServer.layerToolSearch)
      : McpHttpServer.layerDesktopToolkit;

    const codexCliLayer = Layer.mock(CodexCliSessions.CodexCliSessions)({
      stopAll: Effect.succeed({ stoppedSessions: 0, failedSessions: 0, residualPids: [] }),
    });

    const fullLayer = registration.pipe(
      Layer.provideMerge(DesktopActions.layer),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(threadsLayer),
      Layer.provide(
        Layer.mergeAll(runtimeLayer, codexCliLayer, checkpointLayer, storeLayer, settingsLayer),
      ),
    );

    return {
      fullLayer,
      events,
      authorizedInputs,
      runtimeCalls,
      auditedRows,
      forceStopCalls,
      interruptedThreads,
      runsRef,
    };
  });
}

const textOf = (result: McpSchema.CallToolResult) =>
  result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

describe("McpDesktopToolkit", () => {
  it.effect(
    "every desktop action tool calls authorize before callTool; desktop_status skips both",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const toolCalls: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
          ["desktop_snapshot", { use_vision: true }, "Snapshot"],
          ["desktop_screenshot", {}, "Screenshot"],
          ["desktop_click", { loc: [10, 20] }, "Click"],
          ["desktop_type", { loc: [10, 20], text: "hello" }, "Type"],
          ["desktop_scroll", { loc: [10, 20], direction: "down" }, "Scroll"],
          ["desktop_move", { loc: [10, 20] }, "Move"],
          ["desktop_shortcut", { shortcut: "ctrl+s" }, "Shortcut"],
          ["desktop_app", { mode: "launch", name: "Notepad" }, "App"],
          ["desktop_wait", { duration: 1 }, "Wait"],
          ["desktop_wait_for", { condition: "text_exists", text: "Ready" }, "WaitFor"],
          ["desktop_multi_select", { locs: [[10, 20]] }, "MultiSelect"],
          ["desktop_multi_edit", { locs: [[10, 20, "abc"]] }, "MultiEdit"],
          ["desktop_clipboard", { mode: "set", text: "hi" }, "Clipboard"],
          ["desktop_display_inventory", {}, "DisplayInventory"],
        ];

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const call = (name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );

            const statusRes = yield* call("desktop_status", {});
            expect(statusRes.isError).toBe(false);
            expect(statusRes.structuredContent).toEqual({
              runtime: { state: "running", pid: 777 },
              level: "write",
            });
            expect(yield* Ref.get(harness.events)).toEqual([]);

            for (const [toolName, args, expectedWinTool] of toolCalls) {
              yield* Ref.set(harness.events, []);
              const res = yield* call(toolName, args);
              expect(res.isError, `${toolName}: ${textOf(res)}`).toBe(false);
              expect(yield* Ref.get(harness.events)).toEqual([
                "start",
                `authorize:${expectedWinTool}`,
                `callTool:${expectedWinTool}`,
              ]);
              if (toolName === "desktop_screenshot" || toolName === "desktop_snapshot") {
                expect(res.content.map((block) => block.type)).toEqual(["text", "image"]);
              }
            }
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "never calls callTool when authorize declines or refuses, including through tool_call proxy",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          allowAuthorize: () => ({ allowed: false, reason: "Declined by user." }),
          includeToolSearch: true,
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const direct = yield* server
              .callTool({ name: "desktop_click", arguments: { loc: [50, 60] } })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
            expect(direct.isError).toBe(true);
            expect(textOf(direct)).toContain("Declined by user.");

            const proxied = yield* server
              .callTool({
                name: "tool_call",
                arguments: {
                  name: "desktop_type",
                  arguments: { loc: [50, 60], text: "secret-val" },
                },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
            expect(proxied.isError).toBe(true);
            expect(textOf(proxied)).toContain("Declined by user.");
            expect(textOf(proxied)).not.toContain("secret-val");

            expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("rewrites labels to resolved coordinates so approved args equal executed args", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const call = (name: string, args: Record<string, unknown>) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

          const clickRes = yield* call("desktop_click", { label: 7, button: "left" });
          expect(clickRes.isError).toBe(false);

          const multiEditRes = yield* call("desktop_multi_edit", {
            labels: [
              [2, "first"],
              [3, "second"],
            ],
          });
          expect(multiEditRes.isError).toBe(false);

          const authorized = yield* Ref.get(harness.authorizedInputs);
          const executed = yield* Ref.get(harness.runtimeCalls);

          expect(authorized[0]?.args).toEqual({ loc: [70, 140], button: "left" });
          expect(executed[0]?.arguments).toEqual(authorized[0]?.args);

          expect(authorized[1]?.args).toEqual({
            locs: [
              [20, 40, "first"],
              [30, 60, "second"],
            ],
          });
          expect(executed[1]?.arguments).toEqual(authorized[1]?.args);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "refuses execution and audits target_changed when target mutates before lock execution",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          resolveTarget: (_args, callIndex) => ({
            foreground: { process: "notepad.exe", title: "Notepad", handle: 1 },
            points: [
              {
                loc: [100, 200],
                process: callIndex === 0 ? "notepad.exe" : "1password.exe",
                window_title: callIndex === 0 ? "Notepad" : "1Password",
                element_name: callIndex === 0 ? "Editor" : "Master Password",
                control_type: "EditControl",
                is_password: callIndex > 0,
              },
            ],
            window: null,
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const res = yield* server
              .callTool({ name: "desktop_click", arguments: { loc: [100, 200] } })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
            expect(res.isError).toBe(true);
            expect(textOf(res)).toContain("desktop_snapshot");
            expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);

            const audited = yield* Ref.get(harness.auditedRows);
            expect(audited).toHaveLength(1);
            expect(audited[0]).toMatchObject({
              tool: "Click",
              decision: "refuse",
              approver: "policy",
              outcome: "refused",
              floorRule: "target_changed",
            });
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("handles exact, missing, and ambiguous launch resolution without fuzzy launching", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        resolveApp: (name) => {
          if (name === "Notepad") {
            return {
              query: name,
              exact: {
                name: "Notepad",
                app_id: "C:\\Windows\\System32\\notepad.exe",
                executable: "C:\\Windows\\System32\\notepad.exe",
              },
              ambiguous: false,
              closest: { name: "Notepad", app_id: "C:\\Windows\\System32\\notepad.exe" },
            };
          }
          if (name === "Command Promp") {
            return {
              query: name,
              exact: null,
              ambiguous: false,
              closest: { name: "Command Prompt", app_id: "cmd-id" },
            };
          }
          return {
            query: name,
            exact: null,
            ambiguous: true,
            closest: { name: "Python 3.14", app_id: "py-id" },
          };
        },
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const call = (args: Record<string, unknown>) =>
            server
              .callTool({ name: "desktop_app", arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

          const missing = yield* call({ mode: "launch", name: "Command Promp" });
          expect(missing.isError).toBe(true);
          expect(textOf(missing)).toContain("Command Prompt");
          expect(yield* Ref.get(harness.authorizedInputs)).toEqual([]);
          expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);

          const ambiguous = yield* call({ mode: "launch", name: "Python" });
          expect(ambiguous.isError).toBe(true);
          expect(textOf(ambiguous)).toContain("ambiguous");
          expect(yield* Ref.get(harness.authorizedInputs)).toEqual([]);
          expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);

          const exact = yield* call({ mode: "launch", name: "Notepad" });
          expect(exact.isError).toBe(false);
          const authorized = yield* Ref.get(harness.authorizedInputs);
          const executed = yield* Ref.get(harness.runtimeCalls);
          expect(authorized[0]?.args).toEqual({
            mode: "launch",
            name: "Notepad",
            app_id: "C:\\Windows\\System32\\notepad.exe",
          });
          expect(authorized[0]?.target).toEqual({ processName: "notepad.exe" });
          expect(authorized[0]?.launchIdentity).toBe("C:\\Windows\\System32\\notepad.exe");
          expect(executed[0]?.arguments).toEqual(authorized[0]?.args);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("does not execute an approved action once desktop control is turned off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ disableDesktopDuringAuthorize: true });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const call = server
            .callTool({ name: "desktop_click", arguments: { loc: [100, 200] } })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
              Effect.provideService(McpSchema.McpServerClient, client),
            );

          const approvedThenDisabled = yield* call;
          expect(approvedThenDisabled.isError).toBe(true);
          expect(textOf(approvedThenDisabled)).toContain("turned off");
          expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);

          const disabled = yield* call;
          expect(disabled.isError).toBe(true);
          expect(yield* Ref.get(harness.authorizedInputs)).toHaveLength(1);
          expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);
          // Only the refusal before the checkpoint is audited here; the checkpoint audits approvals.
          expect(yield* Ref.get(harness.auditedRows)).toEqual([
            expect.objectContaining({
              tool: "Click",
              decision: "refuse",
              approver: "policy",
              outcome: "refused",
              floorRule: "capability_denied",
            }),
          ]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("does not execute an approved action once its run has ended", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ endRunDuringAuthorize: true });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const actions = yield* DesktopActions.DesktopActions;
          const error = yield* actions
            .run(invocation(), "Click", { loc: [100, 200] })
            .pipe(Effect.flip);
          expect(error.code).toBe("parent_not_active");
          expect(yield* Ref.get(harness.authorizedInputs)).toHaveLength(1);
          expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("a global stop also blocks a run that had not yet used the desktop", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        activeRuns: [
          {
            id: RUN_ID,
            status: "running",
            rootNodeId: NODE_ID,
            providerInstanceId: PROVIDER_ID,
            startedAt: DateTime.makeUnsafe(0),
          },
        ],
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const actions = yield* DesktopActions.DesktopActions;
          yield* actions.stopAll();
          const error = yield* actions
            .run(invocation(), "Click", { loc: [100, 200] })
            .pipe(Effect.flip);
          expect(error.code).toBe("stopped");
          expect(yield* Ref.get(harness.authorizedInputs)).toEqual([]);
          expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect("fails with parent_not_active when no matching active run exists", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        activeRuns: [
          {
            id: RUN_ID,
            status: "running",
            rootNodeId: NODE_ID,
            providerInstanceId: ProviderInstanceId.make("other-provider"),
          },
        ],
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const res = yield* server
            .callTool({ name: "desktop_snapshot", arguments: {} })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
          expect(res.isError).toBe(true);
          expect(textOf(res)).toContain("active run");
          expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);
          expect(yield* Ref.get(harness.auditedRows)).toEqual([
            expect.objectContaining({
              tool: "Snapshot",
              decision: "refuse",
              outcome: "refused",
              floorRule: "parent_not_active",
            }),
          ]);
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "hides desktop tools via EnabledWhen and refuses calls without desktop capability, for subagents, and for outside clients",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            expect(server.tools).toHaveLength(16);

            const checkVisibility = (
              scope: McpInvocationContext.McpInvocationScope | undefined,
            ) => {
              const eff = Effect.sync(
                () =>
                  server.tools.filter(({ annotations }) => {
                    const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
                    return enabledWhen === undefined ? true : enabledWhen(client.initializePayload);
                  }).length,
              );
              return scope === undefined
                ? eff
                : eff.pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
            };

            expect(yield* checkVisibility(undefined)).toBe(0);
            expect(yield* checkVisibility(invocation({ capabilities: ["preview"] }))).toBe(0);
            expect(
              yield* checkVisibility(invocation({ capabilities: ["desktop"], subagent: true })),
            ).toBe(0);
            expect(
              yield* checkVisibility(
                invocation({ capabilities: ["desktop"], outsideClient: true }),
              ),
            ).toBe(0);
            expect(yield* checkVisibility(invocation({ capabilities: ["desktop"] }))).toBe(16);

            // Hidden tools are rejected by McpServer via EnabledWhen, AND handlers refuse directly too.
            for (const badScope of [
              invocation({ capabilities: ["preview"] }),
              invocation({ capabilities: ["desktop"], subagent: true }),
              invocation({ capabilities: ["desktop"], outsideClient: true }),
            ]) {
              const rejected = yield* server
                .callTool({ name: "desktop_status", arguments: {} })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, badScope),
                  Effect.provideService(McpSchema.McpServerClient, client),
                  Effect.flip,
                );
              expect(isInvalidParams(rejected)).toBe(true);

              const directDenied = yield* DesktopActions.requireDesktopCapability(badScope).pipe(
                Effect.flip,
              );
              expect(directDenied.code).toBe("capability_denied");
            }
            expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "merges multi-point targets to the riskiest (password, differing processes, sensitive wording)",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          resolveTarget: () => ({
            foreground: { process: "notepad.exe", title: "Notepad", handle: 1 },
            points: [
              {
                loc: [10, 20],
                process: "notepad.exe",
                window_title: "Notes",
                element_name: "Save",
                control_type: "ButtonControl",
                is_password: false,
              },
              {
                loc: [30, 40],
                process: "chrome.exe",
                window_title: "Checkout",
                element_name: "Pay now",
                control_type: "ButtonControl",
                is_password: true,
              },
            ],
            window: null,
          }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const res = yield* server
              .callTool({
                name: "desktop_multi_select",
                arguments: {
                  locs: [
                    [10, 20],
                    [30, 40],
                  ],
                },
              })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                Effect.provideService(McpSchema.McpServerClient, client),
              );
            expect(res.isError).toBe(false);
            const authorized = yield* Ref.get(harness.authorizedInputs);
            expect(authorized[0]?.target).toEqual({
              windowTitle: "Checkout",
              elementName: "Pay now",
              controlType: "ButtonControl",
              isPassword: true,
            });
            // Differing processes -> processName must be omitted so Rule 9 applies.
            expect(Option.fromUndefinedOr(authorized[0]?.target?.processName)).toEqual(
              Option.none(),
            );
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "stopAll interrupts an in-flight action, force-stops the runtime, interrupts the thread, and blocks later calls in the same run",
    () =>
      Effect.gen(function* () {
        const enteredCall = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          callToolEffect: (input) =>
            input.name === "Wait"
              ? Deferred.succeed(enteredCall, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(
                  new McpSchema.CallToolResult({
                    isError: false,
                    content: [{ type: "text", text: `Executed ${input.name}` }],
                  }),
                ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const actions = yield* DesktopActions.DesktopActions;
            const call = (name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );

            const inFlight = yield* call("desktop_wait", { duration: 30 }).pipe(Effect.forkChild);
            yield* Deferred.await(enteredCall);

            const stopped = yield* actions.stopAll();
            expect(stopped).toEqual({ stoppedThreads: 1 });
            expect(yield* Ref.get(harness.forceStopCalls)).toBe(1);
            const interrupted = yield* Ref.get(harness.interruptedThreads);
            expect(interrupted).toHaveLength(1);
            expect(interrupted[0]).toMatchObject({ threadId: THREAD_ID, runId: RUN_ID });

            const inFlightRes = yield* Fiber.join(inFlight);
            expect(inFlightRes.isError).toBe(true);
            expect(textOf(inFlightRes)).toContain("stopped");

            // Later call in the same run fails with code "stopped".
            const blockedErr = yield* actions
              .run(invocation(), "Click", { loc: [10, 20] })
              .pipe(Effect.flip);
            expect(blockedErr.code).toBe("stopped");

            // A repeated stop has no active run left to interrupt.
            expect(yield* actions.stopAll()).toEqual({ stoppedThreads: 0 });
            expect(yield* Ref.get(harness.interruptedThreads)).toHaveLength(1);

            // A run with no start time cannot show it began after the stop, so it stays stopped.
            yield* Ref.set(harness.runsRef, [
              {
                id: RunId.make("run-desktop-undated"),
                status: "running",
                rootNodeId: NODE_ID,
                providerInstanceId: PROVIDER_ID,
              },
            ]);
            const undated = yield* call("desktop_click", { loc: [10, 20] });
            expect(undated.isError).toBe(true);

            // A new run (next user turn) is not stopped.
            yield* Ref.set(harness.runsRef, [
              {
                id: RunId.make("run-desktop-next"),
                status: "running",
                rootNodeId: NODE_ID,
                providerInstanceId: PROVIDER_ID,
                startedAt: DateTime.makeUnsafe(1_000),
              },
            ]);
            const resumed = yield* call("desktop_click", { loc: [10, 20] });
            expect(resumed.isError).toBe(false);
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("an interrupted stopAll caller still completes the whole stop", () =>
    Effect.gen(function* () {
      const forceStopEntered = yield* Deferred.make<void>();
      const releaseForceStop = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        forceStopGate: Deferred.succeed(forceStopEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseForceStop)),
        ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const actions = yield* DesktopActions.DesktopActions;
          yield* actions.run(invocation(), "Click", { loc: [10, 20] });

          const stopping = yield* actions.stopAll().pipe(Effect.forkChild);
          yield* Deferred.await(forceStopEntered);
          const interrupting = yield* Fiber.interrupt(stopping).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          // Let the interrupt reach the stopping fiber before forceStop may finish.
          for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseForceStop, undefined);
          yield* Fiber.join(interrupting);

          expect(yield* Ref.get(harness.forceStopCalls)).toBe(1);
          expect(yield* Ref.get(harness.interruptedThreads)).toHaveLength(1);
          const blocked = yield* actions
            .run(invocation(), "Click", { loc: [10, 20] })
            .pipe(Effect.flip);
          expect(blocked.code).toBe("stopped");
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "a call already under way when stopAll lands fails stopped; a run started after the stop resumes",
    () =>
      Effect.gen(function* () {
        const recordsEntered = yield* Deferred.make<void>();
        const releaseRecords = yield* Deferred.make<void>();
        const hooks = yield* Ref.make<
          Option.Option<{
            readonly entered: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<void>;
          }>
        >(Option.some({ entered: recordsEntered, release: releaseRecords }));
        const harness = yield* makeHarness({
          activeRuns: [
            {
              id: RUN_ID,
              status: "running",
              rootNodeId: NODE_ID,
              providerInstanceId: PROVIDER_ID,
              startedAt: DateTime.makeUnsafe(0),
            },
          ],
          threadRecordsGate: Ref.get(hooks).pipe(
            Effect.flatMap((hook) =>
              Option.isSome(hook)
                ? Deferred.succeed(hook.value.entered, undefined).pipe(
                    Effect.andThen(Deferred.await(hook.value.release)),
                  )
                : Effect.void,
            ),
          ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const actions = yield* DesktopActions.DesktopActions;
            const parked = yield* actions
              .run(invocation(), "Click", { loc: [10, 20] })
              .pipe(Effect.flip, Effect.forkChild);
            yield* Deferred.await(recordsEntered);
            yield* Ref.set(hooks, Option.none());

            yield* actions.stopAll();
            yield* Deferred.succeed(releaseRecords, undefined);

            expect((yield* Fiber.join(parked)).code).toBe("stopped");
            expect(yield* Ref.get(harness.runtimeCalls)).toEqual([]);
            const later = yield* actions
              .run(invocation(), "Click", { loc: [10, 20] })
              .pipe(Effect.flip);
            expect(later.code).toBe("stopped");

            // The turn ends and the next one starts while a call from before a stop is still parked.
            const reEntered = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            yield* Ref.set(hooks, Option.some({ entered: reEntered, release }));
            const parkedAgain = yield* actions
              .run(invocation(), "Click", { loc: [10, 20] })
              .pipe(Effect.flip, Effect.forkChild);
            yield* Deferred.await(reEntered);
            yield* Ref.set(hooks, Option.none());
            yield* actions.stopAll();
            yield* Ref.set(harness.runsRef, [
              {
                id: RunId.make("run-desktop-after-stop"),
                status: "running",
                rootNodeId: NODE_ID,
                providerInstanceId: PROVIDER_ID,
                startedAt: DateTime.makeUnsafe(1_000),
              },
            ]);
            yield* Deferred.succeed(release, undefined);
            expect((yield* Fiber.join(parkedAgain)).code).toBe("stopped");

            const resumed = yield* actions.run(invocation(), "Click", { loc: [10, 20] });
            expect(resumed.text).toContain("Executed Click");
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect("desktop_stop blocks the caller's active run without stopping the shared runtime", () =>
    Effect.gen(function* () {
      const enteredCall = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        callToolEffect: (input) =>
          input.name === "Wait"
            ? Deferred.succeed(enteredCall, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  content: [{ type: "text", text: `Executed ${input.name}` }],
                }),
              ),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          const actions = yield* DesktopActions.DesktopActions;
          const call = (name: string, args: Record<string, unknown>) =>
            server
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

          const inFlight = yield* call("desktop_wait", { duration: 30 }).pipe(Effect.forkChild);
          yield* Deferred.await(enteredCall);

          const stopRes = yield* call("desktop_stop", {});
          expect(stopRes.isError).toBe(false);
          expect(stopRes.structuredContent).toEqual({ stopped: true });
          expect(yield* Ref.get(harness.forceStopCalls)).toBe(0);
          expect(yield* Ref.get(harness.interruptedThreads)).toEqual([]);

          const inFlightRes = yield* Fiber.join(inFlight);
          expect(inFlightRes.isError).toBe(true);
          expect(textOf(inFlightRes)).toContain("stopped");

          const blockedErr = yield* actions
            .run(invocation(), "Click", { loc: [10, 20] })
            .pipe(Effect.flip);
          expect(blockedErr.code).toBe("stopped");
        }),
      ).pipe(Effect.provide(harness.fullLayer));
    }),
  );

  it.effect(
    "forces approval after two consecutive act failures, exempts observe tools, resets on approval/success, and runs nothing on decline",
    () =>
      Effect.gen(function* () {
        let shouldFailAction = true;
        let declineForced = true;
        const harness = yield* makeHarness({
          allowAuthorize: (input) =>
            input.forceAsk !== undefined && declineForced
              ? { allowed: false, reason: "Declined repeated failure." }
              : { allowed: true, reason: "Allowed in test." },
          callToolEffect: (input) =>
            Effect.succeed(
              new McpSchema.CallToolResult({
                isError: shouldFailAction && input.name !== "Snapshot",
                content: [
                  {
                    type: "text",
                    text:
                      shouldFailAction && input.name !== "Snapshot"
                        ? "Verification read-back mismatch"
                        : `Executed ${input.name}`,
                  },
                ],
              }),
            ),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const call = (name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );

            // Two consecutive act failures.
            expect((yield* call("desktop_type", { loc: [10, 20], text: "a" })).isError).toBe(true);
            expect((yield* call("desktop_click", { loc: [10, 20] })).isError).toBe(true);

            // Observe tool is exempt: no forceAsk, and does not reset the streak.
            expect((yield* call("desktop_snapshot", {})).isError).toBe(false);

            // Third act gets forceAsk; declining runs nothing.
            const callsBeforeDecline = (yield* Ref.get(harness.runtimeCalls)).length;
            const declined = yield* call("desktop_click", { loc: [10, 20] });
            expect(declined.isError).toBe(true);
            expect(textOf(declined)).toContain("Declined repeated failure.");
            expect((yield* Ref.get(harness.runtimeCalls)).length).toBe(callsBeforeDecline);

            // Approving resets the streak and executes; subsequent action has no forceAsk.
            declineForced = false;
            shouldFailAction = false;
            expect((yield* call("desktop_click", { loc: [10, 20] })).isError).toBe(false);
            expect((yield* call("desktop_click", { loc: [10, 20] })).isError).toBe(false);

            const authorized = yield* Ref.get(harness.authorizedInputs);
            expect(authorized[0]?.forceAsk).toBeUndefined();
            expect(authorized[1]?.forceAsk).toBeUndefined();
            expect(authorized[2]?.tool).toBe("Snapshot");
            expect(authorized[2]?.forceAsk).toBeUndefined();
            expect(authorized[3]?.forceAsk).toEqual({
              floorRule: "repeated_failure",
              reason: "Two desktop actions in a row failed; confirm before continuing.",
            });
            expect(authorized[4]?.forceAsk).toEqual({
              floorRule: "repeated_failure",
              reason: "Two desktop actions in a row failed; confirm before continuing.",
            });
            expect(authorized[5]?.forceAsk).toBeUndefined();
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );

  it.effect(
    "appends post-action foreground state for act tools only and ignores resolution failures",
    () =>
      Effect.gen(function* () {
        let failPostForeground = false;
        const harness = yield* makeHarness({
          resolveTargetEffect: (args) => {
            // Post-action foreground probe calls VanatorResolveTarget({}).
            if (Object.keys(args).length === 0 && failPostForeground) {
              return Effect.fail(
                new DesktopRuntimeError({ reason: "call_failed", detail: "uia timeout" }),
              );
            }
            return Effect.succeed(
              jsonToolResult({
                foreground: {
                  process: "notepad.exe",
                  title: "Draft - Notepad",
                  handle: 9001,
                },
                points:
                  Array.isArray(args.loc) && args.loc.length === 2
                    ? [
                        {
                          loc: [Number(args.loc[0]), Number(args.loc[1])],
                          process: "notepad.exe",
                          window_title: "Draft - Notepad",
                          element_name: "Editor",
                          control_type: "DocumentControl",
                          is_password: false,
                        },
                      ]
                    : [],
                window: null,
              }),
            );
          },
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const call = (name: string, args: Record<string, unknown>) =>
              server
                .callTool({ name, arguments: args })
                .pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
                  Effect.provideService(McpSchema.McpServerClient, client),
                );

            const actRes = yield* call("desktop_click", { loc: [10, 20] });
            expect(actRes.isError).toBe(false);
            expect((actRes.structuredContent as { readonly text: string }).text).toContain(
              'After: foreground "Draft - Notepad" (notepad.exe)',
            );

            const obsRes = yield* call("desktop_snapshot", {});
            expect(obsRes.isError).toBe(false);
            expect(textOf(obsRes)).not.toContain("After: foreground");

            // Post-action probe failure never fails the action.
            failPostForeground = true;
            const resilientRes = yield* call("desktop_click", { loc: [10, 20] });
            expect(resilientRes.isError).toBe(false);
            expect((resilientRes.structuredContent as { readonly text: string }).text).toContain(
              "Executed Click",
            );
            expect(
              (resilientRes.structuredContent as { readonly text: string }).text,
            ).not.toContain("After: foreground");
          }),
        ).pipe(Effect.provide(harness.fullLayer));
      }),
  );
});
