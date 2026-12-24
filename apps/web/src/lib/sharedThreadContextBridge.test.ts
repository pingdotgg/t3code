import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { asKnownContextRecord, buildMessageContext } from "./composerContextRecords";
import {
  buildSharedThreadContextRecord,
  formatSharedThreadTranscript,
  needsSharedThreadBridge,
  SHARED_THREAD_CONTEXT_KIND,
  sharedSessionThreadFilename,
  threadContextRecordFromSharedThread,
} from "./sharedThreadContextBridge.logic";

const decodeMessageContext = Schema.decodeUnknownSync(OrchestrationMessageContext);
const encodeMessageContext = Schema.encodeUnknownSync(
  Schema.toCodecJson(OrchestrationMessageContext),
);

const ENV_MAC = EnvironmentId.make("ae23e051-bcb5-47ce-9e0b-4cab1996cfcc");
const ENV_SANDBOX_A = EnvironmentId.make("sandbox-env-a");
const ENV_SANDBOX_B = EnvironmentId.make("sandbox-env-b");
const THREAD_ID = ThreadId.make("7135d1eb-caad-459b-a9f4-8c1238d4fb39");

describe("sharedSessionThreadFilename", () => {
  it("matches SharedSessionStore filenames on shared volumes", () => {
    expect(sharedSessionThreadFilename("7135d1eb-caad-459b-a9f4-8c1238d4fb39")).toBe(
      "7135d1eb-caad-459b-a9f4-8c1238d4fb39-147a6bdb5bc1.json",
    );
  });
});

describe("needsSharedThreadBridge", () => {
  it("skips same environment, explicit peer links, and natively visible shared-session peers", () => {
    const record = threadContextRecord(
      { environmentId: ENV_MAC, threadId: THREAD_ID },
      "Add Sandbox Runs",
    );

    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: ENV_MAC,
        targetServerConfig: null,
        explicitLinkedEnvironments: new Map(),
        record,
      }),
    ).toBe(false);

    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: ENV_SANDBOX_A,
        targetServerConfig: null,
        explicitLinkedEnvironments: new Map([[ENV_MAC, "MacBook Pro"]]),
        record,
      }),
    ).toBe(false);

    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: ENV_SANDBOX_A,
        targetServerConfig: {
          sharedSessions: {
            enabled: true,
            environments: [{ environmentId: ENV_MAC, label: "MacBook Pro" as never }],
          },
        },
        explicitLinkedEnvironments: new Map(),
        record,
      }),
    ).toBe(false);
  });

  it("bridges references targeting upstream 0.1.13 sandboxes or un-synced sandbox peers", () => {
    const macRecord = threadContextRecord(
      { environmentId: ENV_MAC, threadId: THREAD_ID },
      "Mac Thread",
    );
    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: ENV_SANDBOX_A,
        targetServerConfig: {},
        explicitLinkedEnvironments: new Map(),
        record: macRecord,
      }),
    ).toBe(true);

    const sandboxBRecord = threadContextRecord(
      { environmentId: ENV_SANDBOX_B, threadId: THREAD_ID },
      "Sandbox B Thread",
    );
    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: ENV_MAC,
        targetServerConfig: {
          sharedSessions: {
            enabled: true,
            environments: [{ environmentId: ENV_MAC, label: "MacBook Pro" as never }],
          },
        },
        explicitLinkedEnvironments: new Map(),
        record: sandboxBRecord,
      }),
    ).toBe(true);
  });

  it("bridges disconnected explicitly-linked sandboxes when target uses sbx-sessions or lacks native sharedSessions", () => {
    const sandboxRecord = threadContextRecord(
      { environmentId: ENV_SANDBOX_B, threadId: THREAD_ID },
      "Sleeping Sandbox Chat",
    );
    const explicitLinks = new Map([[ENV_SANDBOX_B, "sbx-daring-penguin"]]);

    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: ENV_SANDBOX_A,
        targetServerConfig: {
          sharedSessions: {
            enabled: true,
            backend: "sbx-sessions",
            environments: [],
          },
        },
        explicitLinkedEnvironments: explicitLinks,
        sourceEnvironmentConnected: false,
        record: sandboxRecord,
      }),
    ).toBe(true);

    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: ENV_SANDBOX_A,
        targetServerConfig: null,
        explicitLinkedEnvironments: explicitLinks,
        sourceEnvironmentConnected: false,
        record: sandboxRecord,
      }),
    ).toBe(true);

    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: ENV_SANDBOX_A,
        targetServerConfig: {
          sharedSessions: {
            enabled: true,
            backend: "sbx-sessions",
            environments: [],
          },
        },
        explicitLinkedEnvironments: explicitLinks,
        sourceEnvironmentConnected: true,
        record: sandboxRecord,
      }),
    ).toBe(false);

    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: ENV_SANDBOX_A,
        targetServerConfig: {
          sharedSessions: {
            enabled: true,
            environments: [{ environmentId: ENV_SANDBOX_B, label: "sbx-daring-penguin" as never }],
          },
        },
        explicitLinkedEnvironments: explicitLinks,
        sourceEnvironmentConnected: false,
        record: sandboxRecord,
      }),
    ).toBe(false);
  });
});

describe("formatSharedThreadTranscript", () => {
  it("skips empty or idleCompaction messages and preserves chronological order within budget", () => {
    const formatted = formatSharedThreadTranscript(
      [
        { role: "user", text: "   ", idleCompaction: undefined },
        { role: "user", text: "/compact", idleCompaction: "onReturn" },
        {
          role: "user",
          text: "Older message that overflows the budget",
          idleCompaction: undefined,
        },
        { role: "assistant", text: "Recent answer", idleCompaction: undefined },
        { role: "user", text: "Latest question", idleCompaction: undefined },
      ],
      60,
    );

    expect(formatted.totalMessages).toBe(3);
    expect(formatted.truncated).toBe(true);
    expect(formatted.transcript).toContain("[assistant]\nRecent answer");
    expect(formatted.transcript).toContain("[user]\nLatest question");
    expect(formatted.transcript).not.toContain("Older message");
    expect(formatted.transcript.indexOf("Recent answer")).toBeLessThan(
      formatted.transcript.indexOf("Latest question"),
    );
  });
});

describe("buildSharedThreadContextRecord", () => {
  it("validates as OrchestrationMessageContext, projects to provider text, and unwraps for chips", () => {
    const refRecord = threadContextRecord(
      { environmentId: ENV_MAC, threadId: THREAD_ID },
      "Add Sandbox Runs",
    );
    const sharedFile = `/mnt/t3-sessions/${ENV_MAC}/threads/${sharedSessionThreadFilename(THREAD_ID)}`;
    const bridged = buildSharedThreadContextRecord({
      record: refRecord,
      environmentLabel: "MacBook Pro",
      sharedSessionFile: sharedFile,
      messages: [
        { role: "user", text: "Implement sbxctl integration", idleCompaction: undefined },
        { role: "assistant", text: "Wired SandboxService and UI.", idleCompaction: undefined },
      ],
    });

    expect(bridged.kind).toBe(SHARED_THREAD_CONTEXT_KIND);

    const built = buildMessageContext({
      terminalContexts: [],
      reviewComments: [],
      previewAnnotations: [],
      threadContexts: [bridged],
    })!;
    const encoded = encodeMessageContext(built);
    const decoded = decodeMessageContext(encoded);
    expect(decoded.records).toHaveLength(1);

    const promptRef = formatComposerContextReference(refRecord);
    const projected = projectComposerContextForProvider({
      text: `Compare with ${promptRef}`,
      records: decoded.records,
    });

    expect(projected).toContain(`[Shared thread: Add Sandbox Runs; ref=${refRecord.contextId}]`);
    expect(projected).toContain(`<context kind="shared-thread" id="${refRecord.contextId}">`);
    expect(projected).toContain("Implement sbxctl integration");
    expect(projected).toContain("Wired SandboxService and UI.");
    expect(projected).toContain(sharedFile);

    const unwrapped = asKnownContextRecord(decoded.records[0]);
    expect(unwrapped).toEqual(refRecord);
    expect(threadContextRecordFromSharedThread(decoded.records[0]!)).toEqual(refRecord);
  });

  it("enforces the UnknownContextRecord 64k payload limit even with quote-heavy messages", () => {
    const refRecord = threadContextRecord(
      { environmentId: ENV_MAC, threadId: THREAD_ID },
      "Heavy Quotes",
    );
    const quoteStorm = '"\\'.repeat(25_000);
    const bridged = buildSharedThreadContextRecord({
      record: refRecord,
      messages: [
        { role: "user", text: "Earlier context", idleCompaction: undefined },
        { role: "assistant", text: quoteStorm, idleCompaction: undefined },
      ],
    });

    const serializedLength = JSON.stringify(bridged.payload).length;
    expect(serializedLength).toBeLessThanOrEqual(64_000);
    expect((bridged.payload as { truncated?: boolean }).truncated).toBe(true);
    expect(() =>
      decodeMessageContext({
        version: 1,
        records: [bridged],
      }),
    ).not.toThrow();
  });

  it("bridges sbx-session records with rawTranscript and sessions MCP read_session hint", () => {
    const sbxEnv = EnvironmentId.make("sbx-session:my-sandbox");
    const refRecord = threadContextRecord(
      { environmentId: sbxEnv, threadId: THREAD_ID },
      "Debug CUDA kernel",
    );

    expect(
      needsSharedThreadBridge({
        targetEnvironmentId: EnvironmentId.make("env-sandbox-1"),
        targetServerConfig: {
          sharedSessions: {
            enabled: true,
            backend: "sbx-sessions",
            environments: [{ environmentId: sbxEnv, label: "my-sandbox" }],
          },
        },
        explicitLinkedEnvironments: new Map(),
        record: refRecord,
      }),
    ).toBe(true);

    const bridged = buildSharedThreadContextRecord({
      record: refRecord,
      environmentLabel: "my-sandbox · claude",
      rawTranscript: "# User\nFix CUDA kernel\n\n# Assistant\nUpdated block size.",
      rawTranscriptTruncated: false,
    });

    const payload = bridged.payload as {
      transcript?: string;
      note?: string;
      environmentLabel?: string;
    };
    expect(payload.environmentLabel).toBe("my-sandbox · claude");
    expect(payload.transcript).toContain("Fix CUDA kernel");
    expect(payload.note).toContain("read_session");
  });
});
