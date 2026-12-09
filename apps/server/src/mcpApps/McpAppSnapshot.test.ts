// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";

import {
  MCP_APP_PAGE_ATTACHMENT_PREFIX,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import { snapshotMcpApp } from "./McpAppSnapshot.ts";

const makeTempDir = () =>
  Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-mcp-snapshot-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

describe("McpAppSnapshot", () => {
  it.effect(
    "writes concurrent page snapshots atomically without clobbering or leaking temp files",
    () =>
      Effect.gen(function* () {
        const attachmentsDir = yield* makeTempDir();
        const html = "<!doctype html><html><body><p>Concurrent page</p></body></html>";
        const input = {
          pageSegment: `${MCP_APP_PAGE_ATTACHMENT_PREFIX}abc123-def456`,
          attachmentsDir,
          server: "executor",
          tool: "items.show_items",
          resourceUri: "ui://items/list.html",
          contents: [{ uri: "ui://items/list.html", mimeType: MCP_APP_MIME_TYPE, text: html }],
        };

        const results = yield* Effect.all(
          Array.from({ length: 8 }, () => snapshotMcpApp(input)),
          { concurrency: "unbounded" },
        );

        const first = results[0];
        assert.isDefined(first);
        for (const ref of results) {
          assert.deepStrictEqual(ref, first);
        }

        const entries = NodeFS.readdirSync(attachmentsDir);
        assert.deepStrictEqual(entries, [`${first!.attachmentId}.html`]);
        const stored = NodeFS.readFileSync(
          NodePath.join(attachmentsDir, `${first!.attachmentId}.html`),
          "utf8",
        );
        assert.include(stored, "<p>Concurrent page</p>");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("removes only its temp file on write failure without touching an existing target", () =>
    Effect.gen(function* () {
      const attachmentsDir = yield* makeTempDir();
      const realFs = yield* FileSystem.FileSystem;
      const html = "<!doctype html><html><body><p>Existing live page</p></body></html>";
      const input = {
        pageSegment: `${MCP_APP_PAGE_ATTACHMENT_PREFIX}abc123-def456`,
        attachmentsDir,
        server: "executor",
        tool: "items.show_items",
        resourceUri: "ui://items/list.html",
        contents: [{ uri: "ui://items/list.html", mimeType: MCP_APP_MIME_TYPE, text: html }],
      };

      const live = yield* snapshotMcpApp(input);
      assert.isDefined(live);
      const targetPath = NodePath.join(attachmentsDir, `${live!.attachmentId}.html`);
      const originalBytes = NodeFS.readFileSync(targetPath, "utf8");

      // Simulate a concurrent writer whose stat missed the file and whose rename fails.
      const failingFs = FileSystem.makeNoop({
        ...realFs,
        stat: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "stat",
              pathOrDescriptor: targetPath,
            }),
          ),
        rename: () =>
          Effect.fail(
            PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "FileSystem",
              method: "rename",
              pathOrDescriptor: targetPath,
            }),
          ),
      });

      const failed = yield* snapshotMcpApp(input).pipe(
        Effect.provideService(FileSystem.FileSystem, failingFs),
        Effect.exit,
      );
      assert.strictEqual(failed._tag, "Failure");
      assert.strictEqual(NodeFS.readFileSync(targetPath, "utf8"), originalBytes);
      assert.deepStrictEqual(NodeFS.readdirSync(attachmentsDir), [`${live!.attachmentId}.html`]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("sweeps stale mcp-app-pages HTML snapshots while preserving fresh ones and thread HTML", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "t3code-page-snapshot-sweep-"),
    );
    try {
      const now = 1_800_000_000_000;
      const staleSeconds = (now - 8 * 24 * 60 * 60 * 1000) / 1000;
      const freshSeconds = (now - 2 * 24 * 60 * 60 * 1000) / 1000;
      const uuid = "00000000-0000-4000-8000-000000000002";

      const stalePagePath = NodePath.join(
        attachmentsDir,
        `${MCP_APP_PAGE_ATTACHMENT_PREFIX}abc123-def456-${uuid}-html.html`,
      );
      const freshPagePath = NodePath.join(
        attachmentsDir,
        `${MCP_APP_PAGE_ATTACHMENT_PREFIX}abc123-999999-${uuid}-html.html`,
      );
      const threadHtmlPath = NodePath.join(attachmentsDir, `thread-1-${uuid}-html.html`);

      NodeFS.writeFileSync(stalePagePath, "<html>stale</html>");
      NodeFS.utimesSync(stalePagePath, staleSeconds, staleSeconds);
      NodeFS.writeFileSync(freshPagePath, "<html>fresh</html>");
      NodeFS.utimesSync(freshPagePath, freshSeconds, freshSeconds);
      NodeFS.writeFileSync(threadHtmlPath, "<html>thread</html>");
      NodeFS.utimesSync(threadHtmlPath, staleSeconds, staleSeconds);

      assert.deepStrictEqual(sweepStalePendingAttachments({ attachmentsDir, nowMs: now }), {
        deleted: 1,
      });
      assert.isFalse(NodeFS.existsSync(stalePagePath));
      assert.isTrue(NodeFS.existsSync(freshPagePath));
      assert.isTrue(NodeFS.existsSync(threadHtmlPath));
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });
});
