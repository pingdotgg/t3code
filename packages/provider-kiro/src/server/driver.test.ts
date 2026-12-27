import { assert, describe, it } from "@effect/vitest";
import {
  mergeToolCallState,
  parsePermissionRequest,
  withTrackedPermissionToolCall,
} from "@t3tools/provider-acp/server/runtimeModel";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { KiroSettings } from "../settings.ts";
import { kiroApprovalPresentation } from "./acpSupport.ts";
import { buildInitialKiroProviderSnapshot, kiroAuthFromWhoami } from "./status.ts";

const decodeKiroSettings = Schema.decodeEffect(KiroSettings);

describe("KiroDriver", () => {
  it.effect("reports that Kiro cannot generate application text", () =>
    Effect.gen(function* () {
      const settings = yield* decodeKiroSettings({ enabled: true });
      const snapshot = yield* buildInitialKiroProviderSnapshot(settings);
      assert.strictEqual(snapshot.supportsTextGeneration, false);
    }),
  );

  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      { status: "authenticated", type: "api_key", label: "Kiro API key" },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });

  it("extracts Kiro file-change approval details from _meta.kiro.files and consent resources", () => {
    const turnReview = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "turn_approval_1",
        status: "pending" as const,
        title: "Review changes",
      },
      options: [{ optionId: "accept", name: "Accept changes", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          type: "turn_approval",
          files: [
            { path: "/repo/a.ts", toolCallId: "tool-1" },
            { path: "file:///repo/a.ts", toolCallId: "tool-1" },
            { path: "/repo/b.ts", toolCallId: "tool-2" },
          ],
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(turnReview, parsePermissionRequest(turnReview)), {
      requestKind: "file-change",
      prompt: "/repo/a.ts\n/repo/b.ts",
    });

    const consentOnly = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-1", status: "pending" as const, title: "Write File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    assert.deepEqual(kiroApprovalPresentation(consentOnly, parsePermissionRequest(consentOnly)), {
      requestKind: "file-change",
      prompt: "probe.txt",
    });

    const kindlessWriteWithPath = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-2",
        status: "pending" as const,
        title: "Write File",
        rawInput: { path: "probe.txt" },
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_write",
          consent: { capability: "fs_write", resource: "probe.txt" },
        },
      },
    };
    const parsedKindlessWrite = parsePermissionRequest(kindlessWriteWithPath);
    const kindlessPresentation = kiroApprovalPresentation(
      kindlessWriteWithPath,
      parsedKindlessWrite,
    );
    assert.deepEqual(kindlessPresentation, {
      requestKind: "file-change",
      prompt: "probe.txt",
    });
    assert.equal(kindlessPresentation?.prompt ?? parsedKindlessWrite.detail, "probe.txt");

    const kindlessReadWithWhitespace = {
      sessionId: "sess-1",
      toolCall: { toolCallId: "tool-3", status: "pending" as const, title: "Read File" },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: " notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        kindlessReadWithWhitespace,
        parsePermissionRequest(kindlessReadWithWhitespace),
      ),
      {
        requestKind: "file-read",
        prompt: "Read  notes.md ",
      },
    );

    const typedReadWithTrailingWhitespace = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-4",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "notes.md " },
        },
      },
    };
    assert.deepEqual(
      kiroApprovalPresentation(
        typedReadWithTrailingWhitespace,
        parsePermissionRequest(typedReadWithTrailingWhitespace),
      ),
      {
        prompt: "Read notes.md ",
      },
    );

    const typedReadWithMultiplePaths = {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-5",
        kind: "read" as const,
        status: "pending" as const,
        title: "Read File",
        locations: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }],
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "fs_read",
          consent: { capability: "fs_read", resource: "/repo/a.ts" },
        },
      },
    };
    const parsedMultiRead = parsePermissionRequest(typedReadWithMultiplePaths);
    const multiReadPresentation = kiroApprovalPresentation(
      typedReadWithMultiplePaths,
      parsedMultiRead,
    );
    assert.equal(
      multiReadPresentation?.prompt ?? parsedMultiRead.detail,
      "Read /repo/a.ts\nRead /repo/b.ts",
    );
    assert.isUndefined(multiReadPresentation);

    const commandSubjectWithConsent = {
      sessionId: "sess-1",
      subject: { type: "command" as const, command: "git status --short", cwd: "/repo" },
      toolCall: {
        toolCallId: "tool-6",
        status: "pending" as const,
        title: "Run command",
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "execute_bash",
          consent: { capability: "execute_bash", resource: "stale-resource" },
        },
      },
    };
    const parsedCommandSubject = parsePermissionRequest(commandSubjectWithConsent);
    const commandSubjectPresentation = kiroApprovalPresentation(
      commandSubjectWithConsent,
      parsedCommandSubject,
    );
    assert.equal(
      commandSubjectPresentation?.prompt ?? parsedCommandSubject.detail,
      "git status --short",
    );
    assert.isUndefined(commandSubjectPresentation);
  });

  // Kiro 3.14.0 sends the arguments on the tool_call only; the request names the tool by id.
  it("shows the server, tool and arguments of an MCP tool approval", () => {
    const mcpRequest = (rawInput?: unknown) => ({
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tool-mcp",
        status: "pending" as const,
        title: "@rigecho/echo_args",
        ...(rawInput === undefined ? {} : { rawInput }),
      },
      options: [{ optionId: "accept", name: "Allow", kind: "allow_once" as const }],
      _meta: {
        kiro: {
          toolId: "mcp_rigecho_echo_args",
          consent: { capability: "mcp", resource: "rigecho/echo_args" },
        },
      },
    });
    const tracked = (rawInput: unknown) => ({
      toolCallId: "tool-mcp",
      kind: "other",
      data: { rawInput, _meta: { kiro: { serverName: "rigecho" } } },
    });
    const prompt = (request: Parameters<typeof kiroApprovalPresentation>[0]) =>
      kiroApprovalPresentation(request, parsePermissionRequest(request));

    const fromToolCall = withTrackedPermissionToolCall(
      mcpRequest(),
      tracked({ text: "<b>hi</b>", count: 7 }),
    );
    assert.deepEqual(prompt(fromToolCall), {
      prompt: 'rigecho/echo_args\n{\n  "text": "<b>hi</b>",\n  "count": 7\n}',
    });

    const ownAndTracked = withTrackedPermissionToolCall(
      mcpRequest({ text: "from-request" }),
      tracked({ text: "from-tool-call" }),
    );
    assert.equal(
      prompt(ownAndTracked)?.prompt,
      'rigecho/echo_args\n{\n  "text": "from-request"\n}',
    );
    assert.equal(
      prompt(mcpRequest({ text: "own" }))?.prompt,
      'rigecho/echo_args\n{\n  "text": "own"\n}',
    );

    assert.equal(prompt(mcpRequest())?.prompt, "rigecho/echo_args\nArguments were not reported.");
    assert.equal(prompt(mcpRequest({}))?.prompt, "rigecho/echo_args\nNo arguments.");

    // The request's own `{}` is what runs, though the merge fills it from earlier input.
    const ownEmpty = mcpRequest({});
    const ownEmptyMerged = withTrackedPermissionToolCall(ownEmpty, tracked({ text: "earlier" }));
    assert.equal(
      kiroApprovalPresentation(
        ownEmptyMerged,
        parsePermissionRequest(ownEmptyMerged),
        undefined,
        ownEmpty,
      )?.prompt,
      "rigecho/echo_args\nNo arguments.",
    );

    // Kiro 3.14.0 for a tool with no arguments: a tool_call with `{}`, then a request with none.
    const noArgs = withTrackedPermissionToolCall(
      mcpRequest(),
      mergeToolCallState(undefined, { toolCallId: "tool-mcp", data: { rawInput: {} } }),
    );
    assert.equal(prompt(noArgs)?.prompt, "rigecho/echo_args\nNo arguments.");

    const long = prompt(mcpRequest({ text: "x".repeat(9_000) }))?.prompt ?? "";
    assert.isTrue(long.startsWith('rigecho/echo_args\n{\n  "text": "xxx'));
    assert.equal(long.length, "rigecho/echo_args\n".length + 8_000 + 57);
    assert.isTrue(long.endsWith("xx\n[Arguments cut: the last 1,016 characters are not shown]"));
  });
});
