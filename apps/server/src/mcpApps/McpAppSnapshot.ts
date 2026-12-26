import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  injectMcpAppCsp,
  mcpAppAllowAttribute,
  mcpAppContentSecurityPolicy,
  MCP_APP_MAX_HTML_BYTES,
  MCP_APP_MIME_TYPE,
  MCP_APP_RESOURCE_SCHEME,
  readMcpAppCsp,
  readMcpAppPermissions,
  type McpAppReference,
} from "@t3tools/shared/mcpApp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Predicate from "effect/Predicate";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId, refreshedMcpAppId } from "../attachmentStore.ts";

const encoder = new TextEncoder();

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

const prepareDocument = Effect.fn("McpAppSnapshot.prepareDocument")(function* (input: {
  readonly server: string;
  readonly resourceUri: string;
  readonly contents: ReadonlyArray<unknown>;
}) {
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
  const permissions = readMcpAppPermissions(ui.permissions);
  return {
    html: injectMcpAppCsp(document.html, csp),
    ...(csp === undefined ? {} : { csp }),
    ...(permissions === undefined ? {} : { permissions }),
    ...(typeof ui.prefersBorder === "boolean" ? { prefersBorder: ui.prefersBorder } : {}),
  };
});

export const snapshotMcpApp = Effect.fn("McpAppSnapshot.snapshot")(function* (input: {
  readonly attachmentsDir: string;
  readonly threadId: ThreadId;
  readonly server: string;
  readonly tool: string;
  readonly resourceUri: string;
  readonly contents: ReadonlyArray<unknown>;
}) {
  const document = yield* prepareDocument(input);
  if (!document) return undefined;
  // The `-html` suffix makes the asset route serve it as a sandboxed document.
  const attachmentId = createAttachmentId(input.threadId, "html");
  const filePath =
    attachmentId === null
      ? null
      : resolveAttachmentRelativePath({
          attachmentsDir: input.attachmentsDir,
          relativePath: `${attachmentId}.html`,
        });
  if (attachmentId === null || filePath === null) return undefined;
  const { html, ...metadata } = document;
  const fileSystem = yield* FileSystem.FileSystem;
  // Failed or interrupted writes remove documents that thread deletion cannot yet find.
  yield* fileSystem
    .writeFileString(filePath, html)
    .pipe(Effect.onError(() => fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore)));
  return {
    attachmentId,
    server: input.server,
    tool: input.tool,
    resourceUri: input.resourceUri,
    ...metadata,
  } satisfies McpAppReference;
});

export const refreshMcpApp = Effect.fn("McpAppSnapshot.refresh")(function* (input: {
  readonly attachmentsDir: string;
  readonly threadId: ThreadId;
  readonly app: McpAppReference;
  readonly resourceUri: string;
  readonly contents: ReadonlyArray<unknown>;
}) {
  const { app, resourceUri, contents } = input;
  const document = yield* prepareDocument({ server: app.server, resourceUri, contents });
  // The saved result and its sandbox belong together. A different policy needs a new card.
  if (
    !document ||
    mcpAppContentSecurityPolicy(document.csp) !== mcpAppContentSecurityPolicy(app.csp) ||
    mcpAppAllowAttribute(document.permissions) !== mcpAppAllowAttribute(app.permissions)
  )
    return undefined;
  const attachmentId = refreshedMcpAppId(input.threadId, app.attachmentId);
  if (attachmentId === null) return undefined;
  const filePath = resolveAttachmentRelativePath({
    attachmentsDir: input.attachmentsDir,
    relativePath: `${attachmentId}.html`,
  });
  if (filePath === null) return undefined;
  const fs = yield* FileSystem.FileSystem;
  const current = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined));
  if (current !== document.html) {
    // A cancellation must not release the thread lock while the rename is in flight.
    yield* Effect.uninterruptible(writeFileStringAtomically({ filePath, contents: document.html }));
  }
  return { attachmentId, prefersBorder: document.prefersBorder === true };
});
