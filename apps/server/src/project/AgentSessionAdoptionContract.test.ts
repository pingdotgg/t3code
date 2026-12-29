import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AgentSessionAdoptionPreviewInput,
  AgentSessionAdoptionPreviewResult,
} from "./AgentSessionAdoptionContract.ts";

const decodeResult = Schema.decodeUnknownSync(AgentSessionAdoptionPreviewResult);
const decodeInput = Schema.decodeUnknownSync(AgentSessionAdoptionPreviewInput);

const readyResult = (baseline: Record<string, string>) => ({
  _tag: "Ready",
  preview: {
    planId: "plan-1",
    operationId: "operation-1",
    snapshotToken: "token-1",
    source: { provider: "pi", providerInstanceId: "pi-main", providerSessionId: "session-1" },
    sourceNativeSession: {
      providerId: "pi",
      providerInstanceId: "pi-main",
      nativeSessionId: "session-1",
    },
    projectId: "project-1",
    workspaceRoot: "/workspace",
    baseline,
    snapshotId: "snapshot-1",
    sourceFingerprint: "fingerprint-1",
    nativeCoverage: "complete",
    displayCoverage: "complete",
    sourceMessageCount: 2,
    displayedMessageCount: 2,
  },
});

describe("agent session adoption preview result", () => {
  it("accepts each typed expected resolution outcome", () => {
    expect(decodeResult({ _tag: "ProjectMissing" })).toEqual({ _tag: "ProjectMissing" });
    expect(decodeResult({ _tag: "ProjectChanged" })).toEqual({ _tag: "ProjectChanged" });
    expect(decodeResult({ _tag: "SourceMissing" })).toEqual({ _tag: "SourceMissing" });
    expect(decodeResult({ _tag: "SourceAmbiguous", matchCount: 2 })).toEqual({
      _tag: "SourceAmbiguous",
      matchCount: 2,
    });
    expect(
      decodeResult({ _tag: "SourceIncomplete", reason: "selected-transcript-unreadable" }),
    ).toEqual({ _tag: "SourceIncomplete", reason: "selected-transcript-unreadable" });
    expect(decodeResult({ _tag: "UnsupportedSource" })).toEqual({ _tag: "UnsupportedSource" });
  });

  it("accepts both ready baseline variants and the path-free preview input", () => {
    expect(
      decodeResult(
        readyResult({
          _tag: "SourceSessionBase",
          snapshotId: "source-snapshot-1",
          fingerprint: "source-fingerprint-1",
          workspaceId: "source-workspace-1",
        }),
      )._tag,
    ).toBe("Ready");
    expect(
      decodeResult(
        readyResult({
          _tag: "RecipientWorkspace",
          projectId: "project-1",
          workspaceId: "recipient-workspace-1",
          workspaceRoot: "/workspace",
          fingerprint: "recipient-fingerprint-1",
        }),
      )._tag,
    ).toBe("Ready");
    expect(
      decodeInput({
        operationId: "operation-1",
        source: {
          provider: "pi",
          providerInstanceId: "pi-main",
          providerSessionId: "session-1",
        },
        projectId: "project-1",
        isolationMode: "isolated-copy",
        snapshotId: "snapshot-1",
        selectionId: "selection-1",
      }).snapshotId,
    ).toBe("snapshot-1");
  });

  it("rejects ready previews whose native source reference conflicts with source identity", () => {
    const baseline = {
      _tag: "SourceSessionBase",
      snapshotId: "source-snapshot-1",
      fingerprint: "source-fingerprint-1",
      workspaceId: "source-workspace-1",
    };
    const mismatches = [
      (result: ReturnType<typeof readyResult>) => {
        result.preview.sourceNativeSession.providerId = "codex";
      },
      (result: ReturnType<typeof readyResult>) => {
        result.preview.sourceNativeSession.providerInstanceId = "another-instance";
      },
      (result: ReturnType<typeof readyResult>) => {
        result.preview.sourceNativeSession.nativeSessionId = "another-session";
      },
    ];

    for (const mismatch of mismatches) {
      const result = readyResult(baseline);
      mismatch(result);
      expect(() => decodeResult(result)).toThrow();
    }
  });

  it("rejects ambiguous results with fewer than two matching sessions", () => {
    expect(() => decodeResult({ _tag: "SourceAmbiguous", matchCount: 1 })).toThrow();
  });

  it("rejects displayed message counts larger than source counts", () => {
    const baseline = {
      _tag: "SourceSessionBase",
      snapshotId: "source-snapshot-1",
      fingerprint: "source-fingerprint-1",
      workspaceId: "source-workspace-1",
    };
    const inconsistent = readyResult(baseline);
    inconsistent.preview.sourceMessageCount = 1;
    inconsistent.preview.displayedMessageCount = 2;
    expect(() => decodeResult(inconsistent)).toThrow();
  });

  it("rejects malformed identity counts and resolution reasons", () => {
    expect(() => decodeResult({ _tag: "SourceAmbiguous", matchCount: -1 })).toThrow();
    expect(() => decodeResult({ _tag: "SourceIncomplete", reason: "unknown-reason" })).toThrow();
    expect(() =>
      decodeInput({
        operationId: " ",
        source: { provider: "pi", providerInstanceId: "pi-main", providerSessionId: "session-1" },
        projectId: "project-1",
        isolationMode: "isolated-copy",
        snapshotId: "snapshot-1",
        selectionId: "selection-1",
      }),
    ).toThrow();
  });
});
