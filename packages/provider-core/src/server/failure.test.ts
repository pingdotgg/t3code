import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  knownProviderFailureMessage,
  makeProviderFailure,
  makeProviderFailureTurnItem,
  MAX_PROVIDER_FAILURE_MESSAGE_LENGTH,
  ContextHandoffBudgetError,
  ContextHandoffBackgroundWorkError,
} from "./failure.ts";
import * as IdAllocator from "./IdAllocator.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

it("redacts credentials and URL secrets from provider failures", () => {
  const failure = makeProviderFailure({
    message:
      'request failed: Authorization: Bearer bearer-secret https://user:pass@example.test/path?access_token=url-secret#fragment {"token":"json-secret"} api_key=key-secret sk-abcdefghijklmnop',
    code: "provider_rejected",
    class: "provider_error",
  });

  assert.equal(failure.class, "provider_error");
  assert.equal(failure.code, "provider_rejected");
  assert.include(failure.message, "[REDACTED]");
  assert.include(failure.message, "https://example.test/path");
  assert.notInclude(failure.message, "bearer-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "url-secret");
  assert.notInclude(failure.message, "json-secret");
  assert.notInclude(failure.message, "key-secret");
  assert.notInclude(failure.message, "sk-abcdefghijklmnop");
});

it("redacts credentials whose key names end in a credential word", () => {
  const failure = makeProviderFailure({
    code: '{"refresh_token":"code value"}',
    message:
      'oauth refresh failed: client_secret=client-value refresh_token=refresh-value {"client_secret":"json-value"} clientSecret: camel-value X-Auth-Token: header-value max_tokens=4096',
  });

  assert.equal(failure.code, '{"refresh_token":"[REDACTED]"}');
  assert.equal(
    failure.message,
    'oauth refresh failed: client_secret=[REDACTED] refresh_token=[REDACTED] {"client_secret":"[REDACTED]"} clientSecret: [REDACTED] X-Auth-Token: [REDACTED] max_tokens=4096',
  );
});

it("reports an oversized provider request as not retryable instead of the gateway's error page", () => {
  for (const message of [
    "413 <html>\n<head><title>413 Request Entity Too Large</title></head>\n<body>\n<center><h1>413 Request Entity Too Large</h1></center>\n<hr><center>nginx</center>\n</body>\n</html>",
    "unexpected status 413 Payload Too Large: request body exceeds the limit",
    'API Error: 413 {"type":"error","error":{"type":"request_too_large"}}',
  ]) {
    const failure = makeProviderFailure({ message, class: "provider_error", retryable: true });

    assert.equal(failure.class, "provider_error");
    assert.equal(failure.retryable, false);
    assert.equal(
      failure.message,
      "This thread's request is too large for the provider (HTTP 413), so retrying fails the same way. Start a fresh session with /clear, or continue in a new thread.",
    );
  }
  for (const message of [
    "Request too large for gpt-4o on tokens per min (TPM): Limit 30000, Requested 41300.",
    "Rate limited after 413 requests.",
    "Tool result content too large to return.",
  ]) {
    const failure = makeProviderFailure({ message, retryable: true });
    assert.equal(failure.message, message);
    assert.equal(failure.retryable, true);
  }
});

it("does not expose arbitrary cause messages and preserves explicit messages", () => {
  const cause = new Error("Adapter failed", {
    cause: new Error("Session expired. Sign in again."),
  });
  for (const value of [
    cause,
    Cause.fail(cause),
    "Session expired. Sign in again.",
    { message: "Session expired. Sign in again." },
  ]) {
    assert.equal(makeProviderFailure({ cause: value }).message, "Provider turn failed.");
    assert.equal(
      makeProviderFailure({ cause: value, message: "Provider connection closed." }).message,
      "Provider connection closed.",
    );
  }
});

it("preserves actionable T3 errors wrapped by turn startup", () => {
  for (const error of [
    new ContextHandoffBudgetError(),
    new ContextHandoffBackgroundWorkError(),
    new ProviderSetupError({
      instanceId: ProviderInstanceId.make("codex"),
      operation: "runtime",
      detail: "Codex 0.144.3 does not work with this T3 Code release.",
    }),
  ]) {
    const cause = new ProviderAdapter.ProviderAdapterTurnStartError({
      driver: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread:handoff-error"),
      providerThreadId: ProviderThreadId.make("provider-thread:handoff-error"),
      runId: RunId.make("run:handoff-error"),
      cause: error,
    });
    assert.equal(makeProviderFailure({ cause: Cause.fail(cause) }).message, error.message);
  }
  const unanswered = {
    _tag: "CodexAppServerUnresponsiveError",
    message: "Codex app-server did not answer turn/start within 2 minutes.",
  };
  assert.equal(
    makeProviderFailure({
      cause: Cause.fail({ _tag: "ProviderAdapterEventStreamError", cause: unanswered }),
    }).message,
    unanswered.message,
  );
});

it("explains ACP sign-in and MCP startup failures without exposing agent details", () => {
  const providerSessionId = ProviderSessionId.make("provider-session:private-id");
  const sessionOpenFailure = (code: number, details?: string, method = "session/new") => ({
    _tag: "ProviderSessionOpenError",
    cause: new ProviderAdapter.ProviderAdapterOpenSessionError({
      driver: ProviderDriverKind.make("acpRegistry"),
      providerSessionId,
      cause: Cause.fail({
        _tag: "AcpRequestError",
        method,
        code,
        errorMessage: "Private agent text",
        data: { details },
      }),
    }),
  });

  assert.equal(
    makeProviderFailure({ cause: Cause.fail(sessionOpenFailure(-32000)) }).message,
    "The provider needs you to sign in. Sign in from its provider settings or with its own CLI or app, then retry the turn.",
  );
  assert.isUndefined(knownProviderFailureMessage(sessionOpenFailure(-32603)));
  assert.isUndefined(knownProviderFailureMessage(sessionOpenFailure(-32603, "fetch failed")));
  const details = "MCP private-name initialize failed: HTTP 401: private details";
  for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
    assert.equal(
      makeProviderFailure({
        cause: Cause.fail(sessionOpenFailure(-32603, details, method)),
      }).message,
      "The agent could not initialize an MCP server. Check the agent's MCP server settings and reconnect.",
    );
  }
  assert.isUndefined(
    knownProviderFailureMessage(sessionOpenFailure(-32603, details, "session/prompt")),
  );
});

it("explains a session an ACP agent refuses because it was sent MCP servers", () => {
  const messageFor = (error: { code: number; errorMessage: string; data?: unknown }) =>
    makeProviderFailure({
      cause: new ProviderAdapter.ProviderAdapterOpenSessionError({
        driver: ProviderDriverKind.make("acpRegistry"),
        providerSessionId: ProviderSessionId.make("provider-session:mcp-refused"),
        cause: { _tag: "AcpRequestError", method: "session/new", ...error },
      }),
    }).message;

  for (const refusal of [
    {
      code: -32602,
      errorMessage: "Invalid params: session-level mcpServers declarations are not supported",
    },
    {
      code: -32603,
      errorMessage: "Internal error",
      data: { details: "ACP bridge mode does not support per-session MCP servers. Private hint." },
    },
  ]) {
    const message = messageFor(refusal);
    assert.match(message, /does not accept the MCP servers/u);
    assert.notMatch(message, /session-level|Private hint/u);
  }
  assert.notMatch(
    messageFor({ code: -32602, errorMessage: "Invalid params: cwd is not supported" }),
    /MCP/u,
  );
});

it("surfaces Codex managed requirements rejections for simple and compound policy variants", () => {
  const codexRejection = (message: string) =>
    new ProviderAdapter.ProviderAdapterTurnStartError({
      driver: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread:codex-requirements"),
      providerThreadId: ProviderThreadId.make("provider-thread:codex-requirements"),
      runId: RunId.make("run:codex-requirements"),
      cause: {
        _tag: "CodexAppServerRequestError",
        method: "turn/start",
        message,
      },
    });

  assert.equal(
    makeProviderFailure({
      cause: Cause.fail(
        codexRejection(
          "invalid thread settings override: invalid value for `approval_policy`: `Never` is not in the allowed set [OnRequest, UnlessTrusted]",
        ),
      ),
    }).message,
    "Codex's managed requirements do not allow `approval_policy` `Never`, which this thread's access mode uses. Switch the thread to an access mode the policy allows.",
  );

  assert.equal(
    makeProviderFailure({
      cause: Cause.fail(
        codexRejection(
          "invalid thread settings override: invalid value for `approval_policy`: `Granular(GranularApprovalConfig { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true })` is not in the allowed set [Never, OnRequest, UnlessTrusted]",
        ),
      ),
    }).message,
    "Codex's managed requirements do not allow `approval_policy` `Granular`, which this thread's access mode uses. Switch the thread to an access mode the policy allows.",
  );

  const sandboxFailure = makeProviderFailure({
    cause: Cause.fail(
      codexRejection(
        'invalid thread settings override: invalid value for `sandbox_mode`: `WorkspaceWrite { writable_roots: ["/private/secret"] }` is not in the allowed set [ReadOnly]',
      ),
    ),
  });
  assert.equal(
    sandboxFailure.message,
    "Codex's managed requirements do not allow `sandbox_mode` `WorkspaceWrite`, which this thread's access mode uses. Switch the thread to an access mode the policy allows.",
  );
  assert.notInclude(sandboxFailure.message, "/private/secret");

  // Codex 0.177's permission-profile requirements reject Full access with this wording.
  const profileFailure = makeProviderFailure({
    cause: Cause.fail(codexRejection("managed requirements do not allow `:danger-full-access`")),
  });
  assert.include(profileFailure.message, "managed requirements");
  assert.include(profileFailure.message, "Switch the thread to an access mode the policy allows.");

  assert.isUndefined(
    knownProviderFailureMessage(codexRejection("unrelated internal codex error with secret=xyz")),
  );
});

it("does not expose defect text nested inside a known error category", () => {
  const failure = makeProviderFailure({
    cause: {
      _tag: "ProviderAdapterEventStreamError",
      cause: new Error(
        `Session rejected: Bearer nested-secret https://user:pass@example.test/path?token=secret ${"x".repeat(5000)}`,
      ),
    },
  });
  assert.include(failure.message, "provider event stream closed unexpectedly");
  assert.notInclude(failure.message, "Session rejected:");
  assert.notInclude(failure.message, "nested-secret");
  assert.notInclude(failure.message, "user:pass");
  assert.notInclude(failure.message, "token=secret");
  assert.isBelow(failure.message.length, MAX_PROVIDER_FAILURE_MESSAGE_LENGTH);
});

it("truncates long provider failure messages at whole grapheme clusters", () => {
  const limit = MAX_PROVIDER_FAILURE_MESSAGE_LENGTH - 1;
  for (const cluster of ["\u{1F1E9}\u{1F1EA}", "\u{1F469}\u200D\u{1F4BB}", "e\u0301"]) {
    const kept = "x".repeat(limit - cluster.length + 1);
    const failure = makeProviderFailure({ message: `${kept}${cluster} tail` });
    assert.equal(failure.message, `${kept}…`);
  }
});

it("keeps only trusted Google account verification URLs on provider failures", () => {
  const validUrls = [
    "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn",
    "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture",
  ];
  for (const url of validUrls) {
    assert.equal(makeProviderFailure({ verificationUrl: url }).verificationUrl, url);
  }
  for (const invalid of [
    undefined,
    "",
    "http://accounts.google.com/v3/signin/continue?plt=fixture",
    "https://accounts.google.com/v3/signin/continue?",
    "https://accounts.google.com/logout?continue=https://example.invalid",
    "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
    "https://accounts.google.com/v3/signin/continue?plt=fixture#frag",
    "https://accounts.google.com/v3/signin/continue?plt=fixture\u0007",
  ]) {
    assert.isUndefined(makeProviderFailure({ verificationUrl: invalid }).verificationUrl);
  }
});

it.effect("keys terminal failure items by provider turn across retries and fallback paths", () =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const driver = ProviderDriverKind.make("codex");
    const runId = RunId.make("run:provider-failure-id");
    const base = {
      idAllocator,
      driver,
      threadId: ThreadId.make("thread:provider-failure-id"),
      runId,
      nodeId: NodeId.make("node:provider-failure-id"),
      providerThreadId: ProviderThreadId.make("provider-thread:provider-failure-id"),
      itemOrdinal: 101,
      failure: makeProviderFailure({ message: "Provider failed" }),
      occurredAt: DateTime.makeUnsafe("2026-06-22T12:00:00.000Z"),
    } as const;
    const firstTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:first");
    const secondTurnId = ProviderTurnId.make("provider-turn:provider-failure-id:second");

    const firstAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: firstTurnId,
    });
    const retriedAttempt = makeProviderFailureTurnItem({
      ...base,
      providerTurnId: secondTurnId,
    });
    const ingestorFallback = makeProviderFailureTurnItem({
      ...base,
      runId: null,
      nodeId: null,
      providerTurnId: firstTurnId,
    });

    assert.notEqual(firstAttempt.id, retriedAttempt.id);
    assert.equal(firstAttempt.id, ingestorFallback.id);
    assert.equal(firstAttempt.ordinal, 101);
  }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)))),
);

it("marks permanent causes, codes, and 4xx/storage messages as non-retryable while keeping transient crashes retryable", () => {
  const authFailure = makeProviderFailure({
    cause: Cause.fail({ _tag: "AcpRequestError", code: -32000, errorMessage: "Sign in" }),
  });
  assert.equal(authFailure.class, "permission_error");
  assert.equal(authFailure.retryable, false);

  for (const cause of [
    { _tag: "AcpModelSelectionError", model: "gemini-helium" },
    { _tag: "ProviderResumeUnsupportedError" },
    { _tag: "ProviderSetupError", message: "Missing binary" },
    { _tag: "AcpRequestError", code: -32002, errorMessage: "Not found" },
    { _tag: "AcpProcessExitedError", code: 2, cause: { reason: "storageFull" } },
    { _tag: "RuntimePolicyAboveCeilingError" },
  ]) {
    assert.equal(makeProviderFailure({ cause }).retryable, false);
  }

  for (const message of [
    'The agent did not accept the model "gemini-helium". Choose another model for this provider, then retry.',
    "Sign in with ChatGPT to use managed Codex.",
    'unexpected status 403 Forbidden: {"detail":{"error_code":"access_denied"}}',
    '{\n  "error": { "message": "Bad Request" },\n  "status": 400\n}',
    "The T3 Code server could not read or write its database (SQLITE_IOERR).",
  ]) {
    assert.equal(makeProviderFailure({ message, class: "provider_error" }).retryable, false);
  }

  assert.equal(
    makeProviderFailure({
      code: "BINVALID_ARGUMENT",
      message: "Request contains an invalid argument.",
    }).retryable,
    false,
  );
  assert.notEqual(
    makeProviderFailure({
      cause: { _tag: "AcpProcessExitedError", code: 1073807364 },
      class: "provider_error",
    }).retryable,
    false,
  );
  assert.notEqual(
    makeProviderFailure({
      message: "The T3 Code server database is busy (SQLITE_BUSY). Wait a moment, then retry.",
      class: "unknown",
    }).retryable,
    false,
  );
});
