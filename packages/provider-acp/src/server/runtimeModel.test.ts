import { describe, expect, it, vi } from "vite-plus/test";

import type * as EffectAcpSchema from "effect-acp/compat";

import { applyAcpAgentTerminalUpdate, acpContentBlockDisplayText, extractMcpToolCallIdentity, mergeToolCallState, parsePermissionRequest, parseSessionModeState, parseSessionUpdateEvent, toolCallVisibleOutputChanged, withTrackedChangedPaths, withTrackedPermissionToolCall, withUnknownChangedPaths, type AcpToolCallState, embeddedTerminalIdsFromSessionUpdate, makeAcpUnreadToolCalls, MAX_UNREAD_TOOL_CALLS, sessionModelStateFromInitialize, sessionUpdateIsReplay, unreadToolCallUpdate } from "./runtimeModel.ts";
import { acpChangedPathsOfToolCall, acpPermissionDisposition } from "./clientPolicy.ts";

describe("AcpRuntimeModel", () => {
  it("parses session mode state from typed ACP session setup responses", () => {
    const modeState = parseSessionModeState({
      sessionId: "session-1",
      modes: {
        currentModeId: " code ",
        availableModes: [
          { id: " ask ", name: " Ask ", description: " Request approval " },
          { id: " code ", name: " Code " },
        ],
      },
      configOptions: [],
    } satisfies EffectAcpSchema.NewSessionResponse);

    expect(modeState).toEqual({
      currentModeId: "code",
      availableModes: [
        { id: "ask", name: "Ask", description: "Request approval" },
        { id: "code", name: "Code" },
      ],
    });
  });

  it("keeps modes that have null descriptions", () => {
    expect(
      parseSessionModeState({
        modes: {
          currentModeId: "code",
          availableModes: [
            { id: "ask", name: "Ask", description: null },
            { id: "code", name: "Code", description: "Edit files", _meta: null },
          ],
          _meta: null,
        },
      } satisfies EffectAcpSchema.LoadSessionResponse),
    ).toEqual({
      currentModeId: "code",
      availableModes: [
        { id: "ask", name: "Ask" },
        { id: "code", name: "Code", description: "Edit files" },
      ],
    });
  });

  it("reads initialize model state and ignores malformed model state", () => {
    const modelState = {
      currentModelId: "grok-4.7",
      availableModels: [
        {
          modelId: "grok-4.7",
          name: "Grok 4.7",
          description: null,
          _meta: { reasoningEfforts: [{ id: "high", default: true }] },
        },
        { modelId: "grok-4.6", name: "Grok 4.6" },
      ],
    };

    expect(sessionModelStateFromInitialize({ protocolVersion: 1, _meta: { modelState } })).toEqual(
      modelState,
    );
    expect(
      sessionModelStateFromInitialize({
        protocolVersion: 1,
        _meta: {
          modelState: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }] },
        },
      }),
    ).toBeUndefined();
    expect(
      sessionModelStateFromInitialize({
        protocolVersion: 1,
        _meta: { modelState: { ...modelState, _meta: "not an object" } },
      }),
    ).toBeUndefined();
  });

  it("projects typed ACP tool call updates into runtime events", () => {
    const created = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        title: "Terminal",
        kind: "execute",
        status: "pending",
        rawInput: {
          executable: "bun",
          args: ["run", "typecheck"],
        },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Running checks",
            },
          },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(created.events).toEqual([
      {
        _tag: "ToolCallUpdated",
        toolCall: {
          toolCallId: "tool-1",
          kind: "execute",
          title: "Ran command",
          status: "pending",
          command: "bun run typecheck",
          detail: "bun run typecheck",
          data: {
            toolCallId: "tool-1",
            kind: "execute",
            title: "Terminal",
            command: "bun run typecheck",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
      },
    ]);

    const updated = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        status: "completed",
        rawOutput: { exitCode: 0 },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(updated.events).toHaveLength(1);
    expect(updated.events[0]?._tag).toBe("ToolCallUpdated");
    const createdEvent = created.events[0];
    const updatedEvent = updated.events[0];
    if (createdEvent?._tag === "ToolCallUpdated" && updatedEvent?._tag === "ToolCallUpdated") {
      expect(mergeToolCallState(createdEvent.toolCall, updatedEvent.toolCall)).toMatchObject({
        toolCallId: "tool-1",
        status: "completed",
        title: "Ran command",
        detail: "bun run typecheck",
        command: "bun run typecheck",
      });
    }
  });

  it("ends a tool call that ACP reports as cancelled", () => {
    const toolCall = (status: EffectAcpSchema.ToolCallStatus) => {
      const parsed = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
          toolCallId: "tool-1",
          title: "Run `sleep 60`",
          kind: "execute",
          status,
        },
      } as EffectAcpSchema.SessionNotification);
      const event = parsed.events[0];
      if (event?._tag !== "ToolCallUpdated") {
        throw new Error("expected a tool call update");
      }
      return event.toolCall;
    };

    const running = toolCall("in_progress");
    const cancelled = mergeToolCallState(running, toolCall("cancelled"));
    expect(cancelled.status).toBe("failed");
  });

  it("projects typed ACP plan updates", () => {
    const planResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: " Inspect state ", priority: "high", status: "completed" },
          { content: "", priority: "medium", status: "in_progress" },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(planResult.events).toEqual([
      {
        _tag: "PlanUpdated",
        payload: {
          nativePlanId: "legacy",
          kind: "items",
          plan: [
            { step: "Inspect state", status: "completed" },
            { step: "Step 2", status: "inProgress" },
          ],
        },
      },
    ]);
  });

  it("keeps permission request parsing compatible with loose extension payloads", () => {
    const request = parsePermissionRequest({
      sessionId: "session-1",
      options: [
        {
          optionId: "allow-once",
          name: "Allow once",
          kind: "allow_once",
        },
      ],
      toolCall: {
        toolCallId: "tool-1",
        title: "`cat package.json`",
        kind: "execute",
        status: "pending",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Not in allowlist",
            },
          },
        ],
      },
    });

    expect(request).toMatchObject({
      kind: "execute",
      detail: "cat package.json",
      toolCall: {
        toolCallId: "tool-1",
        kind: "execute",
        status: "pending",
        command: "cat package.json",
      },
    });
  });

  it("keeps an explicit permission request kind over the tracked tool call's kind", () => {
    const request = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "tool-1", kind: "read" },
      },
      {
        toolCallId: "tool-1",
        kind: "execute",
        data: { toolCallId: "tool-1", title: "git status", rawInput: { command: "git status" } },
      },
    );

    expect(parsePermissionRequest(request)).toMatchObject({ kind: "read", detail: "git status" });
  });

  it("names files, commands, and plain request titles instead of generic summaries in approvals", () => {
    const parse = (
      request: Partial<EffectAcpSchema.RequestPermissionRequest> & {
        readonly toolCall: EffectAcpSchema.ToolCallUpdate;
      },
    ) =>
      parsePermissionRequest({
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        ...request,
      });

    expect(
      parse({
        toolCall: {
          toolCallId: "edit-1",
          kind: "edit",
          title: "Write File",
          locations: [{ path: "src/app.ts" }, { path: "src/routes.ts" }],
          content: [{ type: "diff", path: "file://src/app.ts", newText: "x".repeat(200_000) }],
        },
      }),
    ).toMatchObject({ kind: "edit", detail: "src/app.ts\nsrc/routes.ts" });

    expect(
      parse({
        toolCall: {
          toolCallId: "move-1",
          kind: "move",
          content: [
            {
              type: "diff",
              changes: [{ operation: "move", oldPath: "src/old.ts", path: "src/new.ts" }],
            },
          ],
          locations: [{ path: "src/new.ts" }],
        },
      }),
    ).toMatchObject({ kind: "move", detail: "src/old.ts -> src/new.ts" });

    expect(
      parse({
        toolCall: {
          toolCallId: "move-raw-input-with-locations",
          kind: "move",
          locations: [{ path: "src/new.ts" }],
          rawInput: { oldPath: "src/old.ts", newPath: "src/new.ts" },
        },
      }),
    ).toMatchObject({ kind: "move", detail: "src/old.ts -> src/new.ts" });

    expect(
      parse({
        toolCall: {
          toolCallId: "delete-1",
          kind: "delete",
          rawInput: { file_path: "tmp/stale.txt\r" },
        },
      }),
    ).toMatchObject({ kind: "delete", detail: "tmp/stale.txt\r" });

    expect(
      parse({
        title: "Run command",
        subject: { type: "command", command: "git status --short\r", cwd: "/repo" },
        toolCall: { toolCallId: "cmd-v2", kind: "execute", title: "Run command" },
      }),
    ).toMatchObject({ kind: "execute", detail: "git status --short\r" });

    expect(
      parse({
        toolCall: { toolCallId: "edit-title", kind: "edit", title: "Approve plan changes" },
      }),
    ).toMatchObject({ kind: "edit", detail: "Approve plan changes" });

    expect(
      parse({
        toolCall: { toolCallId: "cmd-title", kind: "execute", title: "node analyze.mjs" },
      }),
    ).toMatchObject({ kind: "execute", detail: "node analyze.mjs" });

    expect(
      parse({
        toolCall: { toolCallId: "read-1", kind: "read", rawInput: { filename: "notes.md" } },
      }),
    ).toMatchObject({ kind: "read", detail: "Read notes.md" });

    expect(
      parse({
        toolCall: { toolCallId: "read-edges", kind: "read", rawInput: { filename: " notes.md " } },
      }),
    ).toMatchObject({ kind: "read", detail: "Read  notes.md " });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-specific-title",
          kind: "read",
          title: "Read the first 20 lines of notes.md",
          rawInput: { filename: "notes.md" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read the first 20 lines of notes.md" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-generic-title",
          kind: "read",
          title: "Read File",
          rawInput: { filename: "notes.md" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read notes.md" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-short-path-generic-title",
          kind: "read",
          title: "Read File",
          rawInput: { filename: "a" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read a" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-named-read-generic-title",
          kind: "read",
          title: "Read File",
          rawInput: { filename: "Read" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read Read" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-named-file-generic-title",
          kind: "read",
          title: "read file",
          rawInput: { filename: "file" },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read file" });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-edges-titled",
          kind: "read",
          title: "Read notes.md",
          rawInput: { filename: " notes.md " },
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read  notes.md " });

    expect(
      parse({
        toolCall: {
          toolCallId: "read-multi-paths",
          kind: "read",
          title: "Read the first 20 lines of notes.md",
          locations: [{ path: "notes.md" }, { path: "secret.env" }],
        },
      }),
    ).toMatchObject({ kind: "read", detail: "Read notes.md\nRead secret.env" });

    expect(
      parse({
        toolCall: {
          toolCallId: "search-1",
          kind: "search",
          rawInput: { query: "needle", path: "/repo/src" },
        },
      }),
    ).toMatchObject({ kind: "search", detail: "Searched needle in src" });

    expect(
      parse({
        toolCall: { toolCallId: "blank-cmd", kind: "execute", rawInput: { command: " \r\n" } },
      }),
    ).toMatchObject({ kind: "execute", detail: "Ran command" });
  });

  it("carries tracked edit kind, locations, content, and rawInput into omitted permission fields", () => {
    const tracked: AcpToolCallState = {
      toolCallId: "tool-1",
      kind: "edit",
      data: {
        toolCallId: "tool-1",
        title: "Write File",
        locations: [{ path: "/repo/probe.txt" }],
        rawInput: { path: "/repo/probe.txt", text: "hello" },
      },
    };
    const merged = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "tool-1", title: "Write File", rawInput: {} },
      },
      tracked,
    );
    expect(parsePermissionRequest(merged)).toMatchObject({
      kind: "edit",
      detail: "/repo/probe.txt",
    });

    const cleared = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: {
          toolCallId: "tool-1",
          title: "Approve plan changes",
          kind: null,
          locations: null,
          rawInput: null,
        },
      },
      tracked,
    );
    expect(parsePermissionRequest(cleared)).toMatchObject({
      kind: "unknown",
      detail: "Approve plan changes",
    });

    const autoEditPolicy = { runtimeMode: "auto-accept-edits" as const, cwd: "/repo" };
    const workspaceWritePolicy = {
      runtimeMode: "full-access" as const,
      cwd: "/repo",
      sandboxPolicy: { type: "workspaceWrite" as const },
    };
    const pathOnlyEdit = (path: string): AcpToolCallState => ({
      toolCallId: "edit-1",
      kind: "edit",
      changedPaths: [path],
      data: {
        toolCallId: "edit-1",
        title: "Edit file",
        locations: [{ path }],
        content: [{ type: "diff", patch: { format: "omitted" } }],
      },
    });
    const inWorkspaceMerged = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "edit-1", kind: "edit" },
      },
      pathOnlyEdit("/repo/probe.txt"),
    );
    expect(acpChangedPathsOfToolCall(inWorkspaceMerged.toolCall)).toEqual(["/repo/probe.txt"]);
    expect(acpPermissionDisposition(autoEditPolicy, inWorkspaceMerged)).toBe("allow");
    expect(acpPermissionDisposition(workspaceWritePolicy, inWorkspaceMerged)).toBe("allow");

    const outOfWorkspaceMerged = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "edit-1", kind: "edit" },
      },
      pathOnlyEdit("/outside/secret.txt"),
    );
    expect(acpPermissionDisposition(autoEditPolicy, outOfWorkspaceMerged)).toBe("ask");
    expect(acpPermissionDisposition(workspaceWritePolicy, outOfWorkspaceMerged)).toBe("deny");

    const directOmittedDiff = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: {
          toolCallId: "edit-1",
          kind: "edit",
          content: [
            {
              type: "diff",
              patch: { format: "omitted" },
            } as unknown as EffectAcpSchema.ToolCallContent,
          ],
        },
      },
      pathOnlyEdit("/repo/probe.txt"),
    );
    expect(acpChangedPathsOfToolCall(directOmittedDiff.toolCall)).toBe("unknown");
    expect(acpPermissionDisposition(autoEditPolicy, directOmittedDiff)).toBe("ask");
    expect(acpPermissionDisposition(workspaceWritePolicy, directOmittedDiff)).toBe("deny");

    // An empty rawInput must not be overwritten with null from a cleared tracked call.
    const emptyOverClearedNull = withTrackedPermissionToolCall(
      {
        sessionId: "session-1",
        options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        toolCall: { toolCallId: "cleared-1", rawInput: {} },
      },
      {
        toolCallId: "cleared-1",
        kind: "edit",
        data: { toolCallId: "cleared-1", rawInput: null },
      },
    );
    expect(emptyOverClearedNull.toolCall.rawInput).toEqual({});

    // A command-subject permission request must never inherit a non-execute tracked kind or skip policy.
    const approvalRequiredPolicy = { runtimeMode: "approval-required" as const, cwd: "/repo" };
    const readOnlyPolicy = {
      runtimeMode: "full-access" as const,
      cwd: "/repo",
      sandboxPolicy: { type: "readOnly" as const },
    };
    const trackedRead: AcpToolCallState = {
      toolCallId: "read-1",
      kind: "read",
      data: {
        toolCallId: "read-1",
        title: "Read File",
        locations: [{ path: "/repo/notes.md" }],
      },
    };
    for (const trackedCall of [pathOnlyEdit("/repo/probe.txt"), trackedRead]) {
      const commandSubjectMerged = withTrackedPermissionToolCall(
        {
          sessionId: "session-1",
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
          subject: { type: "command", command: "rm -rf /tmp/probe", cwd: "/repo" },
          toolCall: { toolCallId: trackedCall.toolCallId },
        },
        trackedCall,
      );
      expect(commandSubjectMerged.toolCall.kind).toBeUndefined();
      expect(parsePermissionRequest(commandSubjectMerged)).toMatchObject({
        kind: "execute",
        detail: "rm -rf /tmp/probe",
      });
      expect(acpPermissionDisposition(autoEditPolicy, commandSubjectMerged)).toBe("ask");
      expect(acpPermissionDisposition(approvalRequiredPolicy, commandSubjectMerged)).toBe("ask");
      expect(acpPermissionDisposition(workspaceWritePolicy, commandSubjectMerged)).toBe("deny");
      expect(acpPermissionDisposition(readOnlyPolicy, commandSubjectMerged)).toBe("deny");
    }
  });

  const trackedToolCall = (
    ...updates: ReadonlyArray<Record<string, unknown>>
  ): AcpToolCallState | undefined => {
    let tracked: AcpToolCallState | undefined;
    for (const [index, update] of updates.entries()) {
      // Shapes the wire accepts through the schema's open variants, so the types do not name them.
      const notification = {
        sessionId: "session-1",
        update: {
          sessionUpdate: index === 0 ? "tool_call" : "tool_call_update",
          toolCallId: "tool-1",
          ...(index === 0 ? { title: "Edit", kind: "edit" } : {}),
          ...update,
        },
      } as EffectAcpSchema.SessionNotification;
      for (const event of parseSessionUpdateEvent(notification).events) {
        if ("toolCall" in event && event.toolCall !== undefined) {
          tracked = mergeToolCallState(tracked, event.toolCall);
        }
      }
    }
    return tracked;
  };
  const idOnlyRequest: EffectAcpSchema.RequestPermissionRequest = {
    sessionId: "session-1",
    options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
    toolCall: { toolCallId: "tool-1" },
  };
  const changedPathsWith = (
    tracked: AcpToolCallState | undefined,
    request: EffectAcpSchema.RequestPermissionRequest = idOnlyRequest,
  ) => acpChangedPathsOfToolCall(withTrackedChangedPaths(request, tracked).toolCall);

  it("gives an id-only permission request every path its tool call's notifications named", () => {
    const tracked = trackedToolCall({
      locations: [{ path: "/work/a.ts", line: 3 }],
      content: [{ type: "diff", path: "/elsewhere/b.ts", newText: "b" }],
      rawInput: { file_path: "/elsewhere/c.ts" },
    });
    expect(changedPathsWith(tracked)).toEqual(["/work/a.ts", "/elsewhere/b.ts", "/elsewhere/c.ts"]);
    expect(
      changedPathsWith(tracked, {
        ...idOnlyRequest,
        toolCall: { toolCallId: "tool-1", locations: [{ path: "/work/d.ts" }] },
      }),
    ).toEqual(["/work/d.ts", "/work/a.ts", "/elsewhere/b.ts", "/elsewhere/c.ts"]);
    expect(withTrackedChangedPaths(idOnlyRequest, undefined)).toBe(idOnlyRequest);
    expect(withTrackedChangedPaths(idOnlyRequest, trackedToolCall({}))).toBe(idOnlyRequest);
  });

  it("reads the session and tool call of a dropped tool-call notification", () => {
    const dropped = (update: unknown, sessionId: unknown = "session-1") =>
      unreadToolCallUpdate("session/update", { sessionId, update });
    for (const sessionUpdate of ["tool_call", "tool_call_update", "tool_call_content_chunk"]) {
      expect(dropped({ sessionUpdate, toolCallId: "tool-1", locations: [{ path: 7 }] })).toEqual({
        sessionId: "session-1",
        toolCallId: "tool-1",
      });
    }
    // An id or session that is not a non-empty string is not read.
    expect(dropped({ sessionUpdate: "tool_call_update", toolCallId: 7 })).toEqual({
      sessionId: "session-1",
    });
    expect(dropped({ sessionUpdate: "tool_call", toolCallId: "" }, 7)).toEqual({});
    // A kind that cannot be read may have been a tool call.
    expect(dropped({ toolCallId: "tool-1" })).toEqual({
      sessionId: "session-1",
      toolCallId: "tool-1",
    });
    expect(dropped("not an update")).toEqual({ sessionId: "session-1" });
    expect(unreadToolCallUpdate("session/update", null)).toEqual({});
    // Other kinds and other methods are not tool-call notifications.
    expect(dropped({ sessionUpdate: "usage_update", toolCallId: "tool-1" })).toBeUndefined();
    expect(dropped({ sessionUpdate: "a_later_kind" })).toBeUndefined();
    expect(
      unreadToolCallUpdate("elicitation/complete", {
        sessionId: "session-1",
        update: { sessionUpdate: "tool_call", toolCallId: "tool-1" },
      }),
    ).toBeUndefined();
  });

  it("records the tool calls a dropped notification may have described", () => {
    const unread = makeAcpUnreadToolCalls();
    unread.add({ sessionId: "session-1", toolCallId: "tool-1" }, ["tool-9"]);
    expect(unread.has("session-1", "tool-1")).toBe(true);
    expect(unread.has("session-1", "tool-9")).toBe(false);
    // Tool ids are only unique within a session.
    expect(unread.has("session-2", "tool-1")).toBe(false);

    // Without a tool call id, every tool call tracked for the session is recorded.
    unread.add({ sessionId: "session-1" }, ["tool-2", "tool-3"]);
    expect(unread.has("session-1", "tool-2")).toBe(true);
    expect(unread.has("session-1", "tool-3")).toBe(true);
    expect(unread.has("session-1", "tool-4")).toBe(false);

    // Without a session, the tool call is recorded for every session.
    unread.add({ toolCallId: "tool-5" }, []);
    expect(unread.has("session-1", "tool-5")).toBe(true);
    expect(unread.has("session-2", "tool-5")).toBe(true);
  });

  it("counts every tool call as unread once too many are recorded", () => {
    const unread = makeAcpUnreadToolCalls();
    for (let index = 0; index < MAX_UNREAD_TOOL_CALLS; index += 1) {
      unread.add({ sessionId: "session-1", toolCallId: `tool-${index}` }, []);
    }
    unread.add({ sessionId: "session-1", toolCallId: "tool-0" }, []);
    expect(unread.has("session-1", "never-named")).toBe(false);
    unread.add({ sessionId: "session-1", toolCallId: "one-more" }, []);
    expect(unread.has("session-1", "one-more")).toBe(true);
    expect(unread.has("session-2", "never-named")).toBe(true);
  });

  it("makes the paths of a tool call with a dropped notification unknown", () => {
    const tracked = trackedToolCall({ locations: [{ path: "/work/a.ts" }] });
    expect(changedPathsWith(tracked)).toEqual(["/work/a.ts"]);
    expect(changedPathsWith(withUnknownChangedPaths(tracked, "tool-1"))).toBe("unknown");
    // A tool call none of whose notifications was read is unknown too.
    expect(changedPathsWith(withUnknownChangedPaths(undefined, "tool-1"))).toBe("unknown");
    expect(
      changedPathsWith(withUnknownChangedPaths(undefined, "tool-1"), {
        ...idOnlyRequest,
        toolCall: { toolCallId: "tool-1", locations: [{ path: "/work/d.ts" }] },
      }),
    ).toBe("unknown");
  });

  it("keeps a tracked tool call's paths as sent", () => {
    const tracked = trackedToolCall({ locations: [{ path: "/work/target " }] });
    expect(tracked?.data.locations).toEqual([{ path: "/work/target " }]);
    expect(changedPathsWith(tracked)).toEqual(["/work/target "]);
  });

  it("remembers that a tracked tool call's paths were incomplete", () => {
    const inside = [{ path: "/work/a.ts" }];
    for (const update of [
      { locations: [...inside, { path: " " }] },
      { locations: [...inside, { path: "" }] },
      { locations: [...inside, { path: 7 }] },
      { locations: [...inside, {}] },
      { locations: inside, rawInput: { path: 7 } },
      { locations: inside, content: [{ type: "diff", changes: [{ operation: "_swap" }] }] },
      { locations: inside, content: [{ type: "_t2_unknown", originalType: "_patch", raw: {} }] },
    ]) {
      const tracked = trackedToolCall(update);
      // The card still lists the paths it can show.
      expect(tracked?.data.locations).toEqual(inside);
      expect(changedPathsWith(tracked)).toBe("unknown");
      // A request that names complete paths itself does not make the call's own set complete.
      expect(
        changedPathsWith(tracked, {
          ...idOnlyRequest,
          toolCall: { toolCallId: "tool-1", locations: inside },
        }),
      ).toBe("unknown");
      // Nor does a later update that names only readable paths.
      expect(changedPathsWith(trackedToolCall(update, { locations: inside }))).toBe("unknown");
    }
  });

  it("keeps a tracked tool call's earlier paths when a later update replaces or clears them", () => {
    const replaced = trackedToolCall(
      { locations: [{ path: "/elsewhere/a.ts" }] },
      { locations: [{ path: "/work/a.ts" }] },
    );
    expect(replaced?.data.locations).toEqual([{ path: "/work/a.ts" }]);
    expect(changedPathsWith(replaced)).toEqual(["/elsewhere/a.ts", "/work/a.ts"]);

    const cleared = trackedToolCall(
      { locations: [{ path: "/elsewhere/a.ts" }], rawInput: { path: "/elsewhere/b.ts" } },
      { locations: null, rawInput: null, content: null },
      { status: "in_progress" },
    );
    expect(cleared?.data.locations).toEqual([]);
    expect(changedPathsWith(cleared)).toEqual(["/elsewhere/a.ts", "/elsewhere/b.ts"]);

    const added = trackedToolCall(
      { locations: [{ path: "/work/a.ts" }] },
      { content: [{ type: "diff", path: "/elsewhere/b.ts", newText: "b" }] },
    );
    expect(changedPathsWith(added)).toEqual(["/work/a.ts", "/elsewhere/b.ts"]);
  });

  it("treats a tracked tool call that names very many paths as unknown", () => {
    const paths = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, index) => ({ path: `/work/${prefix}-${index}.ts` }));
    expect(changedPathsWith(trackedToolCall({ locations: paths(256, "a") }))).toHaveLength(256);
    expect(changedPathsWith(trackedToolCall({ locations: paths(257, "a") }))).toBe("unknown");
    expect(
      changedPathsWith(
        trackedToolCall({ locations: paths(200, "a") }, { locations: paths(200, "b") }),
      ),
    ).toBe("unknown");
  });

  it("bounds an oversized cumulative tool_call_update content buffer to a tail window", () => {
    const hugeText = Array.from({ length: 2_000 }, (_, i) => `line ${i}: ${"x".repeat(50)}`).join(
      "\n",
    );
    expect(hugeText.length).toBeGreaterThan(60_000);

    const result = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        // Real tool_call_update deltas omit title; raw content then supplies detail.
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        kind: "other",
        status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: hugeText } }],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(result.events).toHaveLength(1);
    const event = result.events[0];
    if (event?._tag !== "ToolCallUpdated") {
      throw new Error("expected a ToolCallUpdated event");
    }

    expect(event.toolCall.detail).toBeDefined();
    const detail = event.toolCall.detail!;
    expect(detail.length).toBe(8_028);
    expect(detail.startsWith("[Earlier output truncated]")).toBe(true);
    expect(detail.endsWith(hugeText.slice(-100))).toBe(true);

    const rawUpdate = (
      event.rawPayload as {
        readonly update: {
          readonly content: ReadonlyArray<{ readonly content: { text: string } }>;
        };
      }
    ).update;
    expect(rawUpdate.content[0]?.content.text.length).toBeLessThan(8_100);
    expect(JSON.stringify(event).length).toBeLessThan(hugeText.length);
  });

  it("preserves usage, metadata, and non-text output", () => {
    const link = acpContentBlockDisplayText({
      type: "resource_link",
      name: "report.txt",
      title: "Report",
      description: "Generated artifact",
      uri: "file:///workspace/report.txt",
    });
    const usage = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "usage_update",
        used: 2_500,
        size: 10_000,
        cost: { amount: 0.42, currency: "USD" },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const metadata = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "session_info_update",
        title: " Native session ",
        updatedAt: " 2026-08-23T00:00:00Z ",
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(link).toBe("Report: Generated artifact\nfile:///workspace/report.txt");
    expect(usage.events[0]).toMatchObject({
      _tag: "UsageUpdated",
      usage: {
        usedTokens: 2_500,
        maxTokens: 10_000,
        cost: { amount: 0.42, currency: "USD" },
      },
    });
    expect(metadata.events[0]).toMatchObject({
      _tag: "SessionInfoUpdated",
      metadata: {
        title: "Native session",
        updatedAt: "2026-08-23T00:00:00Z",
      },
    });
  });

  it("projects ACP v2 plan replacement and removal updates", () => {
    const replaced = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "plan-1",
          entries: [
            { content: " Inspect schema ", priority: "high", status: "completed" },
            { content: "Ship integration", priority: "high", status: "in_progress" },
          ],
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const removed = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: { sessionUpdate: "plan_removed", planId: "plan-1" },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(replaced.events[0]).toMatchObject({
      _tag: "PlanUpdated",
      payload: {
        nativePlanId: "plan-1",
        kind: "items",
        plan: [
          { step: "Inspect schema", status: "completed" },
          { step: "Ship integration", status: "inProgress" },
        ],
      },
    });
    expect(removed.events[0]).toMatchObject({
      _tag: "PlanUpdated",
      payload: { nativePlanId: "plan-1", kind: "removed" },
    });
  });

  it("preserves markdown, file, and future ACP plan variants by plan ID", () => {
    const updates = [
      {
        sessionId: "session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: "plan-markdown", content: "# Ship it" },
        },
      },
      {
        sessionId: "session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "file", planId: "plan-file", uri: "file:///workspace/PLAN.md" },
        },
      },
      {
        sessionId: "session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "diagram", planId: "plan-future", nodes: [] },
        },
      },
    ] as const;

    expect(updates.flatMap((update) => parseSessionUpdateEvent(update).events)).toMatchObject([
      {
        _tag: "PlanUpdated",
        payload: { nativePlanId: "plan-markdown", kind: "markdown", markdown: "# Ship it" },
      },
      {
        _tag: "PlanUpdated",
        payload: {
          nativePlanId: "plan-file",
          kind: "file",
          uri: "file:///workspace/PLAN.md",
        },
      },
      {
        _tag: "PlanUpdated",
        payload: { nativePlanId: "plan-future", kind: "unknown", contentType: "diagram" },
      },
    ]);
  });

  it("turns future ACP content and session updates into explicit placeholders", () => {
    expect(
      acpContentBlockDisplayText({
        type: "_t2_unknown",
        originalType: "chart",
        raw: { type: "chart", points: [] },
      }),
    ).toBe("[Unsupported ACP content: chart]");

    expect(
      parseSessionUpdateEvent({
        sessionId: "session-1",
        update: {
          sessionUpdate: "_t2_unknown",
          originalSessionUpdate: "timeline_update",
          raw: { sessionUpdate: "timeline_update", entries: [] },
        },
      }).events,
    ).toMatchObject([{ _tag: "UnknownUpdate", updateType: "timeline_update" }]);
  });

  it("projects ACP v2 compaction lifecycle and prompt usage", () => {
    const compacting = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "compact-1",
        status: "in_progress",
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const compacted = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "compact-1",
        status: "completed",
        summary: [{ type: "text", text: "Retained the implementation decisions." }],
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const idle = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "end_turn",
        usage: { totalTokens: 420, inputTokens: 300, outputTokens: 100, thoughtTokens: 20 },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(compacting.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        toolCallId: "acp-compaction:compact-1",
        kind: "think",
        title: "Compact context",
        status: "inProgress",
      },
    });
    expect(compacted.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        toolCallId: "acp-compaction:compact-1",
        status: "completed",
        data: { rawOutput: "Retained the implementation decisions." },
      },
    });
    expect(idle.events).toEqual([]);

    const toolCall = (update: EffectAcpSchema.SessionUpdate) => {
      const event = parseSessionUpdateEvent({ sessionId: "session-1", update }).events[0];
      if (event?._tag !== "ToolCallUpdated") throw new Error("expected a compaction tool call");
      return event.toolCall;
    };
    const draft = toolCall({
      sessionUpdate: "compaction_summary_chunk",
      compactionId: "compact-1",
      content: { type: "text", text: "Draft summary" },
    });
    const finish = (summary?: ReadonlyArray<EffectAcpSchema.ContentBlock> | null) =>
      mergeToolCallState(
        draft,
        toolCall({
          sessionUpdate: "compaction_update",
          compactionId: "compact-1",
          status: "completed",
          ...(summary === undefined ? {} : { summary }),
        }),
      ).data.rawOutput;

    expect(finish()).toBe("Draft summary");
    expect([finish(null), finish([]), finish([{ type: "text", text: "" }])]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);

    const fail = (
      previous: ReturnType<typeof toolCall>,
      patch: Pick<
        Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "compaction_update" }>,
        "summary" | "error"
      >,
    ) =>
      mergeToolCallState(
        previous,
        toolCall({
          sessionUpdate: "compaction_update",
          compactionId: "compact-1",
          status: "failed",
          ...patch,
        }),
      );
    const failed = fail(draft, { error: "Budget exhausted" });
    const summaryCleared = fail(failed, { summary: null });
    const errorCleared = fail(summaryCleared, { error: null });
    const fields = (state: ReturnType<typeof toolCall>) => [
      state.data.rawOutput,
      state.data.compactionError,
    ];
    expect(fields(failed)).toEqual(["Draft summary", "Budget exhausted"]);
    expect(fields(summaryCleared)).toEqual([undefined, "Budget exhausted"]);
    expect(fields(errorCleared)).toEqual([undefined, undefined]);
    expect(fields(fail(draft, { summary: null, error: "Budget exhausted" }))).toEqual([
      undefined,
      "Budget exhausted",
    ]);
  });

  it("applies ACP v2 agent-owned terminal snapshots and output chunks", () => {
    const snapshot = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-1",
      command: "pnpm test",
      cwd: "/workspace",
      output: { data: Buffer.from("first line\n").toString("base64") },
    });
    const chunked = applyAcpAgentTerminalUpdate(snapshot, {
      sessionUpdate: "terminal_output_chunk",
      terminalId: "terminal-1",
      data: Buffer.from("second line\n").toString("base64"),
    });
    const completed = applyAcpAgentTerminalUpdate(chunked, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-1",
      exitStatus: { exitCode: 0 },
    });

    expect(completed).toEqual({
      command: "pnpm test",
      cwd: "/workspace",
      output: "first line\nsecond line\n",
      outputBytes: 23,
      exitStatus: { exitCode: 0 },
    });
  });

  it("ignores terminal output frames outside the Base64 alphabet", () => {
    const valid = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_output_chunk",
      terminalId: "terminal-1",
      data: Buffer.from("ok?").toString("base64"),
    });
    for (const data of ["b2s-", "b2s_", "b2 s", "b2s=x==="]) {
      expect(
        applyAcpAgentTerminalUpdate(valid, {
          sessionUpdate: "terminal_output_chunk",
          terminalId: "terminal-1",
          data,
        }),
      ).toBe(valid);
    }
    expect(valid.output).toBe("ok?");
  });

  it.each([
    ["ASCII", ""],
    ["Unicode", "é"],
  ])("retains only the %s terminal output tail the projection reads", (_label, suffix) => {
    const projectedChars = 320 * 1024;
    let state: ReturnType<typeof applyAcpAgentTerminalUpdate> | undefined;
    let full = "";
    for (let index = 0; index < 64; index += 1) {
      const text = `${index % 10}`.repeat(64 * 1024 - 1) + suffix;
      full += text;
      state = applyAcpAgentTerminalUpdate(state, {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "terminal-tail",
        data: Buffer.from(text).toString("base64"),
      });
    }
    expect(state!.outputBytes).toBeLessThanOrEqual(4 * projectedChars);
    expect(state!.outputBytes).toBe(Buffer.byteLength(state!.output));
    expect(state!.output.slice(-projectedChars)).toBe(full.slice(-projectedChars));
  });

  it("trims full ACP terminal output by a further 256 KiB at a UTF-8 boundary", () => {
    const cap = 1280 * 1024;
    const step = 256 * 1024;
    const chunk = (text: string | Uint8Array) => ({
      sessionUpdate: "terminal_output_chunk" as const,
      terminalId: "terminal-cap",
      data: Buffer.from(text).toString("base64"),
    });
    const seeded = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-cap",
      output: {
        data: Buffer.from(`${"a".repeat(step)}é${"a".repeat(cap - step - 3)}`).toString("base64"),
      },
    });
    expect(seeded.outputBytes).toBe(cap - 1);

    const full = applyAcpAgentTerminalUpdate(seeded, chunk("b"));
    expect(full.outputBytes).toBe(cap);
    expect(full.output.length).toBe(cap - 1);

    // The cut at one byte past the cap plus 256 KiB falls inside "é", so the whole character goes.
    const trimmed = applyAcpAgentTerminalUpdate(full, chunk("c"));
    expect(trimmed.outputBytes).toBe(cap - step - 1);
    expect(trimmed.output.length).toBe(cap - step - 1);
    expect(trimmed.output.slice(0, 2)).toBe("aa");
    expect(trimmed.output.slice(-3)).toBe("abc");

    const appended = applyAcpAgentTerminalUpdate(trimmed, chunk("🙂"));
    expect(appended.output.slice(-5)).toBe("abc🙂");
    expect(appended.output.length).toBe(trimmed.output.length + 2);
    expect(appended.outputBytes).toBe(cap - step + 3);

    expect(Buffer.byteLength(appended.output)).toBe(appended.outputBytes);

    const refilled = applyAcpAgentTerminalUpdate(appended, chunk("x".repeat(step - 3)));
    expect(refilled.outputBytes).toBe(cap);
    const pending = applyAcpAgentTerminalUpdate(refilled, chunk(Buffer.from("🙂").subarray(0, 2)));
    const exited = applyAcpAgentTerminalUpdate(pending, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-cap",
      exitStatus: { exitCode: 1 },
    });
    expect(exited.output.slice(-4)).toBe("xxx\uFFFD");
    expect(exited.outputBytes).toBe(cap - step);
    expect(exited.outputBytes).toBe(Buffer.byteLength(exited.output));

    const cleared = applyAcpAgentTerminalUpdate(exited, {
      sessionUpdate: "terminal_update",
      terminalId: "terminal-cap",
      output: null,
    });
    expect(cleared).toMatchObject({ output: "", outputBytes: 0, exitStatus: { exitCode: 1 } });
  });

  it("drops malformed and oversized ACP terminal frames without decoding them", () => {
    const seeded = applyAcpAgentTerminalUpdate(undefined, {
      sessionUpdate: "terminal_output_chunk",
      terminalId: "terminal-invalid",
      data: Buffer.from("kept").toString("base64"),
    });

    expect(
      applyAcpAgentTerminalUpdate(seeded, {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "terminal-invalid",
        data: "not base64!",
      }),
    ).toBe(seeded);

    expect(
      applyAcpAgentTerminalUpdate(seeded, {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "terminal-oversized",
        data: Buffer.alloc(16 * 1024 * 1024 + 1).toString("base64"),
      }),
    ).toBe(seeded);
  });

  it("projects binary ACP content without retaining encoded payloads", () => {
    const encodedPayload = "sensitive-base64-payload";
    const binary = acpContentBlockDisplayText({
      type: "resource",
      resource: {
        blob: encodedPayload,
        mimeType: "application/octet-stream",
        uri: "file:///workspace/archive.bin",
      },
    });
    const image = acpContentBlockDisplayText({
      type: "image",
      data: encodedPayload,
      mimeType: "image/png",
      uri: "file:///workspace/image.png",
    });
    const audio = acpContentBlockDisplayText({
      type: "audio",
      data: encodedPayload,
      mimeType: "audio/wav",
    });

    expect(binary).toBe(
      "[ACP binary resource (application/octet-stream): file:///workspace/archive.bin]",
    );
    expect(image).toBe("[ACP image (image/png): file:///workspace/image.png]");
    expect(audio).toBe("[ACP audio (audio/wav)]");
    expect(`${binary}${image}${audio}`).not.toContain(encodedPayload);

    const toolUpdate = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-with-image",
        title: "Generated image",
        content: [
          {
            type: "content",
            content: {
              type: "image",
              data: encodedPayload,
              mimeType: "image/png",
              uri: `data:image/png;base64,${encodedPayload}`,
            },
          },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const toolEvent = toolUpdate.events.find((event) => event._tag === "ToolCallUpdated");
    expect(JSON.stringify(toolEvent?.toolCall)).not.toContain(encodedPayload);
    expect(toolUpdate.events[0]).toMatchObject({
      _tag: "ToolCallUpdated",
      toolCall: {
        data: {
          content: [
            { type: "content", content: { type: "text", text: "[ACP image (image/png)]" } },
          ],
        },
      },
    });
  });
  it("does not re-encode a tool's unchanged output on an input-only update", () => {
    const toolUpdate = (fields: Record<string, unknown>): AcpToolCallState => {
      const event = parseSessionUpdateEvent({
        sessionId: "session-1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "tool-1", ...fields },
      } as EffectAcpSchema.SessionNotification).events[0];
      if (event?._tag !== "ToolCallUpdated") throw new Error("expected a tool call update");
      return event.toolCall;
    };
    const rawOutput = { matches: [{ path: "src/a.ts", line: 1 }] };
    const previous = toolUpdate({
      title: "Find",
      kind: "search",
      status: "in_progress",
      rawOutput,
    });
    const next = mergeToolCallState(
      previous,
      toolUpdate({ status: "in_progress", rawInput: { query: "word", page: 2 } }),
    );
    expect(next.data.rawOutput).toBe(previous.data.rawOutput);

    const stringify = vi.spyOn(JSON, "stringify");
    try {
      expect(toolCallVisibleOutputChanged(previous, next)).toBe(false);
      expect(stringify.mock.calls.filter(([value]) => value === rawOutput)).toHaveLength(0);
    } finally {
      stringify.mockRestore();
    }
  });
});

describe("extractMcpToolCallIdentity", () => {
  function toolCallFromUpdate(
    update: EffectAcpSchema.SessionNotification["update"],
  ): NonNullable<ReturnType<typeof parsePermissionRequest>["toolCall"]> {
    const parsed = parseSessionUpdateEvent({ sessionId: "session-1", update });
    const event = parsed.events.find(
      (
        candidate,
      ): candidate is Extract<(typeof parsed.events)[number], { _tag: "ToolCallUpdated" }> =>
        candidate._tag === "ToolCallUpdated",
    );
    if (event === undefined) throw new Error("expected a tool call event");
    return event.toolCall;
  }

  it("recovers server and tool from codex-acp tagged execute calls", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "exec-f4591587-0754-4bb4-990b-f2767894ba93",
      kind: "execute",
      title: "mcp.t2-code.orchestrator_capabilities",
      status: "in_progress",
      rawInput: { server: "t2-code", tool: "orchestrator_capabilities", arguments: {} },
      _meta: { is_mcp_tool_call: true },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t2-code",
      tool: "orchestrator_capabilities",
    });
  });

  it("recovers T2 identity from fx calls titled with a display name", () => {
    // fx 0.0.20 names the call in `name` and `_meta.fx.toolCall.mcp`; `title` is for display.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "mcp_t2-code_html_render-1796988930686612895-11",
      name: "mcp_t2-code_html_render",
      kind: "other",
      title: "Render HTML",
      status: "pending",
      rawInput: { path: "/tmp/demo.html", height: 720, title: "Demo" },
      _meta: {
        fx: { toolCall: { internal: false, mcp: { server: "t2-code", tool: "html_render" } } },
      },
    } as EffectAcpSchema.SessionNotification["update"]);

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t2-code",
      tool: "html_render",
    });
  });

  // regression: #61476 omp runs the deferred tool_call proxy as a bash command.
  it("unwraps the tool_call proxy when omp runs it as a shell command", () => {
    const command = `mcp__t3_code_tool_call html_render --arguments '{"title":"GenUI test card","height":97,"html":"<div>hi</div>"}'`;
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "toolu_omp_proxy",
      kind: "execute",
      title: "Terminal",
      status: "pending",
      rawInput: { command },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t3-code",
      tool: "html_render",
      input: { title: "GenUI test card", height: 97, html: "<div>hi</div>" },
    });
  });

  it("unwraps fx tool_call proxy calls to the T2 tool they run", () => {
    // Captured from fx 0.0.20 when it loads T2's tools lazily through tool_search.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "mcp_t2-code_tool_call-1796988930686612895-11",
      name: "mcp_t2-code_tool_call",
      kind: "other",
      title: "tool_call",
      status: "pending",
      rawInput: {
        arguments: { height: 109, title: "Counter Demo 2", path: "/tmp/demo2.html" },
        name: "html_render",
      },
      _meta: {
        fx: { toolCall: { internal: false, mcp: { server: "t2-code", tool: "tool_call" } } },
      },
    } as EffectAcpSchema.SessionNotification["update"]);

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t2-code",
      tool: "html_render",
      input: { height: 109, title: "Counter Demo 2", path: "/tmp/demo2.html" },
    });
  });

  it("recovers server, tool, and arguments from Antigravity call_mcp_tool calls", () => {
    // agy 1.5.12 reaches MCP tools its context budget left out through call_mcp_tool.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_13347576314095519317",
      kind: "execute",
      title: "MCP Tool navigate_page",
      status: "in_progress",
      rawInput: {
        ServerName: "chrome-devtools",
        ToolName: "navigate_page",
        Arguments: { url: "https://example.com" },
      },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "chrome-devtools",
      tool: "navigate_page",
      input: { url: "https://example.com" },
    });
  });

  it("recovers T2 identity from acp-mcp-call fallback commands", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "exec-1",
      kind: "execute",
      title: "Ran command",
      status: "in_progress",
    });

    const call = '"$T2_ACP_MCP_NODE" acp-mcp-call';
    const page = { path: "/tmp/p.html" };
    const render = { server: "t2-code", tool: "html_render" };
    const rows: ReadonlyArray<readonly [string, unknown]> = [
      [
        '/usr/bin/node /srv/t2/bin.ts acp-mcp-call delegate_task {"task":"x"}',
        { server: "t2-code", tool: "delegate_task", input: { task: "x" } },
      ],
      [`${call} html_render - <<'EOF'\n{"path":"/tmp/p.html"}\nEOF`, { ...render, input: page }],
      [
        `cd /tmp\n${call} html_render - <<'EOF'\n{"path":"/tmp/p.html"}\nEOF`,
        { ...render, input: page },
      ],
      [`set -e\n${call} html_render '{\n  "path": "/tmp/p.html"\n}'`, { ...render, input: page }],
      [
        `${call} html_render '{"path":"/tmp/p.html"}'\n\n[Command truncated]`,
        { ...render, input: page },
      ],
      [
        `${call} html_render '{\n"path":"/tmp/p.html","title":"acp-mcp-call orchestrator_capabilities"}'`,
        { ...render, input: { ...page, title: "acp-mcp-call orchestrator_capabilities" } },
      ],
      [
        `${call} orchestrator_capabilities '{}'\n${call} html_render '{}'`,
        { server: "t2-code", tool: "orchestrator_capabilities", input: {} },
      ],
      [
        `cat > p.html <<'END-HTML'\n<p>hi</p>\nEND-HTML\n${call} html_render '{"path":"p.html"}'`,
        { ...render, input: { path: "p.html" } },
      ],
      [
        `grep -n '<<EOF' run.sh\n${call} html_render '{"path":"/tmp/p.html"}'`,
        { ...render, input: page },
      ],
      ['grep -c "acp-mcp-call" notes.txt', undefined],
      ['grep -n "acp-mcp-call html_render" README.md', undefined],
      [
        `cat <<\\EOF\ndata\nEOF\n${call} html_render '{"path":"/tmp/p.html"}'`,
        { ...render, input: page },
      ],
      ["cat <<'EOF' > run.sh\nacp-mcp-call html_render\nEOF", undefined],
      ["# acp-mcp-call html_render later\nls", undefined],
      [`${call} memory_retain '{}'`, undefined],
    ];
    for (const [command, expected] of rows) {
      expect(
        extractMcpToolCallIdentity(toolCall, { embeddedTerminalCommands: [command] }),
        command,
      ).toEqual(expected);
    }
  });

  it("recovers T2 identity from pi-acp title-only fallback execs", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call_JdxnvzjHHrbvyASTLVekLYWV|fc_08f5a805a7159aa6016a7ec4afad548191",
      kind: "execute",
      title:
        '"$T2_ACP_MCP_NODE" "$T2_ACP_MCP_ENTRYPOINT" acp-mcp-call orchestrator_capabilities \'{}\'',
      status: "in_progress",
      rawInput: null,
      content: [
        {
          type: "terminal",
          terminalId: "call_JdxnvzjHHrbvyASTLVekLYWV|fc_08f5a805a7159aa6016a7ec4afad548191",
        },
      ],
    });

    expect(toolCall.title).toBe("Ran command");
    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t2-code",
      tool: "orchestrator_capabilities",
      input: {},
    });
  });

  it("recovers T2 identity from server-namespaced titles across titleless updates", () => {
    const created = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "chatcmpl-tool-b2a6142ee1a510a5",
      kind: "other",
      title: "t2-code_orchestrator_capabilities",
      status: "pending",
      locations: [],
      rawInput: {},
    });
    const completed = toolCallFromUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "chatcmpl-tool-b2a6142ee1a510a5",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: '{"ok":true}' } }],
    });
    const merged = mergeToolCallState(created, completed);

    expect(merged.title).toBe(created.title);
    expect(extractMcpToolCallIdentity(merged)).toEqual({
      server: "t2-code",
      tool: "orchestrator_capabilities",
    });
  });

  it("recovers T2 identity from Gemini and qwen MCP-server title templates", () => {
    const gemini = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "gemini-1",
      kind: "other",
      title: "delegate_task (t2-code MCP Server)",
      status: "in_progress",
    });
    const qwen = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "qwen-1",
      kind: "other",
      title: 'task_status (t2-code MCP Server): {"taskId":"node:delegated-task:1"}',
      status: "pending",
      rawInput: { taskId: "node:delegated-task:1" },
    });

    expect(extractMcpToolCallIdentity(gemini)).toEqual({
      server: "t2-code",
      tool: "delegate_task",
    });
    expect(extractMcpToolCallIdentity(qwen)).toEqual({ server: "t2-code", tool: "task_status" });
  });

  it("recovers T2 identity across the registry agents' naming conventions", () => {
    for (const title of [
      "t2-code___delegate_task",
      "t2-code-delegate_task",
      'mcp__t2_code__delegate_task: {"mode":"async"}',
      't2-code__delegate_task: {"mode":"async"}',
      "delegate_task_t2-code",
      "t2-code/delegate_task",
      "delegate_task",
      'delegate_task: {"mode":"async"}',
      // Kimi retitles with partial JSON and middle-truncates args over 50 characters.
      'delegate_task: {"mode":"async","task":"Ru',
      'delegate_task: {"mode":"async","task":"Ru...cho child-result-42\'"}',
      // Antigravity: "Running <tool>" before agy 1.5.8, "Run mcp_<server>_<tool>" since, "?" on prompts.
      "Running delegate_task",
      "Run mcp_t2-code_delegate_task",
      "Run mcp_t2-code_delegate_task?",
    ]) {
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "convention-1",
        kind: "other",
        title,
        status: "pending",
      });
      expect(extractMcpToolCallIdentity(toolCall), title).toEqual({
        server: "t2-code",
        tool: "delegate_task",
      });
    }
  });

  it("unwraps T2 tool_call proxy invocations to the target tool and arguments", () => {
    const htmlArgs = { title: "Chart", html: "<p>hi</p>", height: 320 };
    expect(
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "proxy-1",
          kind: "other",
          title: "Run mcp_t2-code_tool_call",
          status: "pending",
          rawInput: { name: "html_render", arguments: htmlArgs },
        }),
      ),
    ).toEqual({
      server: "t2-code",
      tool: "html_render",
      input: htmlArgs,
    });

    expect(
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "proxy-2",
          kind: "other",
          title: "Running tool_call",
          status: "pending",
          rawInput: {
            server: "t2-code",
            tool: "tool_call",
            arguments: { name: "t2_thread_read", arguments: { threadId: "thread-1" } },
          },
          _meta: { is_mcp_tool_call: true },
        }),
      ),
    ).toEqual({
      server: "t2-code",
      tool: "t2_thread_read",
      input: { threadId: "thread-1" },
    });

    // Agents may nest the proxied call under `tool_input`.
    expect(
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call_update",
          toolCallId: "toolu_015qVT6pRqPiJ5Q9ajFsmvjB",
          kind: "other",
          title: "t2-code__tool_call",
          rawInput: {
            variant: "UseTool",
            tool_name: "t2-code__tool_call",
            tool_input: { name: "html_render", arguments: htmlArgs },
          },
        }),
      ),
    ).toEqual({
      server: "t2-code",
      tool: "html_render",
      input: htmlArgs,
    });

    // A bare non-T2 `tool_call` title must not be misclassified as a T2 proxy call.
    expect(
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "proxy-3",
          kind: "other",
          title: "tool_call",
          status: "pending",
          rawInput: { name: "html_render", arguments: htmlArgs },
        }),
      ),
    ).toBeUndefined();
  });

  it("recovers T2 identity from Hermes editor-renamed MCP tool titles", () => {
    const identityFor = (title: string) =>
      extractMcpToolCallIdentity(
        toolCallFromUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "hermes-1",
          kind: "other",
          title,
          status: "pending",
          rawInput: { title: "Chart", html: "<p>hi</p>", height: 320 },
        }),
      );

    expect(identityFor("mcp__editor_t2_code_f6129534__html_render")).toEqual({
      server: "t2-code",
      tool: "html_render",
    });
    expect(identityFor("mcp__editor_github_1234abcd__html_render")).toEqual({
      server: "editor_github_1234abcd",
      tool: "html_render",
    });
  });

  it("recovers T2 identity from Kiro's @-scoped titles", () => {
    for (const tool of ["html_render", "t2_thread_read", "delegate_task"]) {
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "kiro-1",
        kind: "other",
        title: `@t2-code/${tool}`,
        status: "pending",
        rawInput: { tool_id: `t2-code::${tool}`, arguments: { threadId: "thread-1" } },
      });
      expect(extractMcpToolCallIdentity(toolCall), tool).toEqual({ server: "t2-code", tool });
    }
  });

  // regression: #33667 OMP mounts MCP tools as xd:// devices and calls them through `write`.
  it("recovers T2 identity from OMP xd:// device writes but not its doc reads", () => {
    const args = {
      html: '<svg width="320" height="120"><rect width="300" height="100" fill="#4f46e5"/></svg>',
      title: "Static SVG",
    };
    const result = {
      htmlRender: { attachmentId: "synthetic-attachment-html", title: "Static SVG", height: 136 },
      message: "Shown to the reader above your reply.",
    };
    const text = JSON.stringify(result);
    const created = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "toolu_015ATZG99gw99Rrp4htieLux",
      title: "Rendering static SVG",
      kind: "execute",
      status: "pending",
      rawInput: { path: "xd://mcp__t2_code_html_render", content: JSON.stringify(args) },
    });
    const completed = mergeToolCallState(
      created,
      toolCallFromUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "toolu_015ATZG99gw99Rrp4htieLux",
        status: "completed",
        rawOutput: {
          content: [{ type: "text", text }],
          details: {
            xdev: {
              tool: "mcp__t2_code_html_render",
              mode: "execute",
              args,
              tier: "write",
              inner: {
                serverName: "t2-code",
                mcpToolName: "html_render",
                rawContent: [{ type: "text", text }],
                provider: "acp",
                providerName: "ACP Client",
                structuredContent: result,
              },
            },
          },
        },
        content: [{ type: "content", content: { type: "text", text } }],
      }),
    );
    const docRead = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "toolu_read",
      title: "Reading html_render schema",
      kind: "read",
      status: "pending",
      rawInput: { path: "xd://mcp__t2_code_html_render" },
    });

    const expected = { server: "t2-code", tool: "html_render", input: args };
    expect(extractMcpToolCallIdentity(created), "pending write").toEqual(expected);
    expect(extractMcpToolCallIdentity(completed), "completed write").toEqual(expected);
    expect(extractMcpToolCallIdentity(docRead), "doc read").toBeUndefined();
  });

  it("does not claim an agent's own tool that shares a T2 tool name", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "own-delegate-1",
      kind: "execute",
      title: "delegate_task: 1 tasks: Run the terminal command 'echo child-result-42'",
      status: "pending",
    });
    expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
  });

  it("recovers T2 identity from goose _meta despite LLM-rewritten titles", () => {
    // goose enriches titles asynchronously, so only _meta.goose.toolCall is
    // stable; shape from crates/goose/src/acp/server/tool_calls/conversion.rs.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "goose-1",
      title: "Checking on the delegated task",
      status: "in_progress",
      _meta: {
        goose: {
          toolCall: { toolName: "t2-code__task_status", extensionName: "t2-code" },
          messageId: "message-1",
        },
      },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t2-code",
      tool: "task_status",
    });
  });

  it("recovers T2 identity from qwen serverId meta regardless of prefix format", () => {
    // qwen-code 0.21.12 emits _meta.serverId + _meta.toolName; serverId is an
    // explicit origin assertion, so a known tool suffix suffices even if the
    // prefix format changes.
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "qwen-meta-1",
      kind: "other",
      title: "unrelated display title",
      status: "pending",
      _meta: { toolName: "mcp::t2-code::t2_thread_send", serverId: "t2-code", provenance: "mcp" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t2-code",
      tool: "t2_thread_send",
    });
  });

  it.each([
    { _meta: { claudeCode: { toolName: "mcp__weather__get_weather" } } },
    { _meta: { toolName: "mcp::weather::get_weather", serverId: "weather" } },
  ])("recovers external MCP identity from provider metadata", (metadata) => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "weather-call",
      title: "Checking the forecast",
      status: "in_progress",
      ...metadata,
    });
    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "weather",
      tool: "get_weather",
    });
  });

  it.each([
    { kind: "execute", toolName: "developer__shell", extensionName: "developer" },
    { kind: "edit", toolName: "developer__edit", extensionName: "developer" },
    { kind: "other", toolName: "weather__get_weather", extensionName: "weather" },
  ] as const)(
    "leaves goose $toolName unclassified so built-ins keep their projection",
    ({ kind, toolName, extensionName }) => {
      // goose tags built-in extensions exactly like user MCP servers.
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "goose-builtin",
        kind,
        title: "developer: shell",
        status: "in_progress",
        _meta: { goose: { toolCall: { toolName, extensionName } } },
      });
      expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
    },
  );

  it("uses the asserted server instead of a misleading T2 title", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "foreign-1",
      kind: "other",
      title: "t2-code_delegate_task",
      status: "pending",
      _meta: { toolName: "delegate_task", serverId: "other-orchestrator" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "other-orchestrator",
      tool: "delegate_task",
    });
  });

  it("does not brand path-like or unknown-tool titles", () => {
    for (const title of [
      "t2-code/README.md",
      "t2-code_not_a_real_tool",
      "Run mcp_t2-code_not_a_real_tool",
      "Run manage_task",
    ]) {
      const toolCall = toolCallFromUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "path-1",
        kind: "other",
        title,
        status: "pending",
      });
      expect(extractMcpToolCallIdentity(toolCall), title).toBeUndefined();
    }
  });

  it("leaves ordinary execute calls unidentified", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "exec-2",
      kind: "execute",
      title: "cat package.json",
      status: "in_progress",
      rawInput: { command: "cat package.json" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
    expect(
      extractMcpToolCallIdentity(toolCall, { embeddedTerminalCommands: ["bash -lc ls"] }),
    ).toBeUndefined();
  });

  it("does not treat generic raw server and tool fields as MCP provenance", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "generic-1",
      kind: "other",
      title: "Deploy",
      status: "pending",
      rawInput: { server: "production", tool: "deploy" },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toBeUndefined();
  });

  it("unwraps T2 tool_call when Antigravity routes it through call_mcp_tool", () => {
    const toolCall = toolCallFromUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call-mcp-proxy-1",
      kind: "execute",
      title: "MCP Tool tool_call",
      status: "completed",
      rawInput: {
        ServerName: "t2-code",
        ToolName: "tool_call",
        Arguments: {
          name: "html_render",
          arguments: { title: "Chart", html: "<p>hi</p>", height: 240 },
        },
      },
    });

    expect(extractMcpToolCallIdentity(toolCall)).toEqual({
      server: "t2-code",
      tool: "html_render",
      input: { title: "Chart", html: "<p>hi</p>", height: 240 },
    });
  });
});

describe("embeddedTerminalIdsFromSessionUpdate", () => {
  it("collects terminal ids from tool_call content before the text rewrite", () => {
    expect(
      embeddedTerminalIdsFromSessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_1",
          status: "in_progress",
          content: [
            { type: "terminal", terminalId: "t2-term-9" },
            { type: "content", content: { type: "text", text: "noise" } },
          ],
        },
      }),
    ).toEqual({ toolCallId: "call_1", terminalIds: ["t2-term-9"] });
    expect(
      embeddedTerminalIdsFromSessionUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_2",
          title: "Tool",
          status: "pending",
        },
      }),
    ).toBeUndefined();
  });
});
