// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts";
import {
  injectMcpAppCsp,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_MIME_TYPE,
  MCP_APP_RESOURCE_SCHEME,
  readMcpAppCsp,
  readMcpAppPermissions,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId, createDeterministicAttachmentId } from "../attachmentStore.ts";

const encoder = new TextEncoder();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function readMcpAppDocument(
  contents: ReadonlyArray<unknown>,
  uri: string,
): { readonly html: string | null; readonly meta: unknown } | undefined {
  for (const content of contents) {
    if (!Predicate.isObject(content)) continue;
    if (content.uri !== undefined && content.uri !== uri) continue;
    const mimeType = typeof content.mimeType === "string" ? content.mimeType : "";
    if (mimeType.replace(/\s+/g, "").toLowerCase() !== MCP_APP_MIME_TYPE) continue;
    // Bound before decoding to avoid oversized copies; UTF-8 is at least string length, base64 decodes to 3/4.
    const html =
      typeof content.text === "string"
        ? content.text.length > MCP_APP_MAX_HTML_BYTES
          ? null
          : content.text
        : typeof content.blob === "string"
          ? content.blob.length > Math.ceil(MCP_APP_MAX_HTML_BYTES / 3) * 4
            ? null
            : Buffer.from(content.blob, "base64").toString("utf8")
          : undefined;
    if (html === null) return { html: null, meta: undefined };
    if (html === undefined || html.trim() === "") continue;
    const meta = Predicate.isObject(content._meta) ? content._meta.ui : undefined;
    return { html, meta };
  }
  return undefined;
}

/**
 * A thread's document gets a random id under the thread's segment, so thread deletion sweeps it.
 * A page's is content-addressed under `pageSegment`: the same document keeps its id and file.
 */
export type McpAppSnapshotOwner =
  | { readonly threadId: ThreadId }
  | { readonly pageSegment: string };

export const snapshotMcpApp = Effect.fn("McpAppSnapshot.snapshot")(function* (
  input: McpAppSnapshotOwner & {
    readonly attachmentsDir: string;
    readonly server: string;
    readonly tool: string;
    readonly resourceUri: string;
    readonly contents: ReadonlyArray<unknown>;
  },
) {
  if (!input.resourceUri.startsWith(MCP_APP_RESOURCE_SCHEME)) return undefined;
  const document = readMcpAppDocument(input.contents, input.resourceUri);
  if (document === undefined) return undefined;
  if (document.html === null || encoder.encode(document.html).byteLength > MCP_APP_MAX_HTML_BYTES) {
    yield* Effect.logWarning("MCP app document exceeds the size limit.", {
      server: input.server,
      resourceUri: input.resourceUri,
    });
    return undefined;
  }
  const ui = Predicate.isObject(document.meta) ? document.meta : {};
  const csp = readMcpAppCsp(ui.csp);
  const stored = injectMcpAppCsp(document.html, csp);
  // The `-html` suffix makes the asset route serve it as a sandboxed document.
  const attachmentId =
    "threadId" in input
      ? createAttachmentId(input.threadId, "html")
      : createDeterministicAttachmentId(
          input.pageSegment,
          encodeJson([input.server, input.resourceUri, stored]),
          "html",
        );
  const filePath =
    attachmentId === null
      ? null
      : resolveAttachmentRelativePath({
          attachmentsDir: input.attachmentsDir,
          relativePath: `${attachmentId}.html`,
        });
  if (attachmentId === null || filePath === null) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const expectedByteLength = encoder.encode(stored).byteLength;
  // A file cut short by a crash has the right name but not the right size.
  const reuse =
    !("threadId" in input) &&
    (yield* fileSystem.stat(filePath).pipe(
      Effect.map((info) => Number(info.size) === expectedByteLength),
      Effect.orElseSucceed(() => false),
    ));
  if (reuse) {
    // Refresh mtime so actively reopened page snapshots are not swept while in use.
    const now = DateTime.toDateUtc(yield* DateTime.now);
    yield* fileSystem.utimes(filePath, now, now).pipe(Effect.ignore);
  } else {
    // Write to a unique `.part` temp file in attachmentsDir and atomically rename into place
    // so concurrent opens cannot clobber each other and errors never delete a live target.
    const tempPath = `${filePath}.${NodeCrypto.randomUUID()}.part`;
    yield* fileSystem.writeFileString(tempPath, stored).pipe(
      Effect.andThen(fileSystem.rename(tempPath, filePath)),
      Effect.onError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
    );
  }
  const permissions = readMcpAppPermissions(ui.permissions);
  return {
    attachmentId,
    server: input.server,
    tool: input.tool,
    resourceUri: input.resourceUri,
    ...(csp === undefined ? {} : { csp }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(typeof ui.prefersBorder === "boolean" ? { prefersBorder: ui.prefersBorder } : {}),
  } satisfies McpAppReference;
});
