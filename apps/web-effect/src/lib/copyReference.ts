import { formatFilePathForClipboard } from "@t3tools/client-runtime/media-actions";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  threadChipCopyTarget,
  type ThreadReferenceCopyTarget,
} from "@t3tools/client-runtime/thread-reference";
import { ComposerContextClipboardFragment } from "@t3tools/contracts/composerContextClipboard";
import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { Toaster } from "../ui/Toaster.ts";
import { msg, select } from "gt-i18n";
import type { M } from "gt-i18n";

import * as SidebarApi from "../services/SidebarApi.ts";

// apps/web's copyThreadReference: what `thread.copyReference` (Cmd/Ctrl+Shift+C) copies. An open
// right-panel surface with its own URL, path, commit or thread wins; otherwise the thread's
// pull request or the thread itself.

export const HOSTED_APP_URL = import.meta.env.VITE_HOSTED_APP_URL?.trim() || DEFAULT_HOSTED_APP_URL;

export const CopyReferenceTarget = Schema.Struct({
  kind: Schema.Literals([
    "browser-url",
    "pull-request",
    "issue",
    "file",
    "folder",
    "commit",
    "thread",
  ]),
  value: Schema.String,
  description: Schema.String,
  fragment: Schema.optional(ComposerContextClipboardFragment),
  paletteTitle: Schema.String,
  keywords: Schema.Array(Schema.String),
  successTitle: Schema.String,
  failureTitle: Schema.String,
});
export type CopyReferenceTarget = typeof CopyReferenceTarget.Type;

const termOf = (url: string) => {
  const singular = (
    sourceControlClients.findByChangeRequestUrl(url) ?? sourceControlClients.get(undefined)
  ).changeRequest.singular;
  return singular === "merge request" ? "mr" : singular === "change request" ? "cr" : "other";
};

export const pullRequestCopyTarget = (url: string, m: M): CopyReferenceTarget => {
  const term = termOf(url);
  return {
    kind: "pull-request",
    value: url,
    description: url,
    paletteTitle: m(
      msg`Copy ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} link`,
    ),
    keywords: ["copy", "pull request", "pr", "merge request", "mr", "link", "url", "reference"],
    successTitle: m(
      msg`${select({ term }, { mr: "MR", cr: "Change request", other: "PR" })} link copied`,
    ),
    failureTitle: m(
      msg`Failed to copy ${select({ term }, { mr: "MR", cr: "change request", other: "PR" })} link`,
    ),
  };
};

export const issueCopyTarget = (url: string, m: M): CopyReferenceTarget => ({
  kind: "issue",
  value: url,
  description: url,
  paletteTitle: m(msg("Copy issue link")),
  keywords: ["copy", "issue", "link", "url", "reference"],
  successTitle: m(msg("Issue link copied")),
  failureTitle: m(msg("Failed to copy issue link")),
});

export const threadCopyTarget = (target: ThreadReferenceCopyTarget, m: M): CopyReferenceTarget => ({
  kind: "thread",
  value: target.value,
  description: target.description,
  ...(target.fragment === undefined ? {} : { fragment: target.fragment }),
  paletteTitle: m(msg("Copy thread")),
  keywords: ["copy", "thread", "thread id", "link", "reference"],
  successTitle: target.successTitle,
  failureTitle: target.failureTitle,
});

const filePathCopyTarget = (
  relativePath: string,
  workspaceRoot: string,
  m: M,
): CopyReferenceTarget => {
  const value = formatFilePathForClipboard(
    relativePath,
    resolvePathLinkTarget(relativePath, workspaceRoot),
  );
  return {
    kind: "file",
    value,
    description: value,
    paletteTitle: m(msg("Copy file path")),
    keywords: ["copy", "file", "path", "link", "reference"],
    successTitle: m(msg("File path copied")),
    failureTitle: m(msg("Failed to copy file path")),
  };
};

/**
 * What an open right-panel surface copies. `"wait"`: a pull request or issue tab whose link is
 * still loading copies nothing rather than the thread; null: the surface has nothing of its own.
 */
export type PanelCopy = CopyReferenceTarget | "wait" | null;

export function panelCopyTarget(
  input: {
    readonly surface:
      | { readonly kind: "preview"; readonly url: string | null }
      | { readonly kind: "pull-request"; readonly url: string | null }
      | { readonly kind: "issue"; readonly url: string | null }
      | { readonly kind: "file"; readonly path: string; readonly attachment: boolean }
      | { readonly kind: "files" }
      | { readonly kind: "diff"; readonly commitSha: string | null }
      | {
          readonly kind: "thread";
          readonly environmentId: EnvironmentId;
          readonly threadId: ThreadId;
          readonly title: string;
        }
      | { readonly kind: "other" };
    readonly workspaceRoot: string;
  },
  m: M,
): PanelCopy {
  const { surface } = input;
  switch (surface.kind) {
    case "preview": {
      const url = surface.url?.trim() ?? "";
      return url.length === 0
        ? null
        : {
            kind: "browser-url",
            value: url,
            description: url,
            paletteTitle: m(msg("Copy browser URL")),
            keywords: ["copy", "browser", "preview", "url", "link", "reference"],
            successTitle: m(msg("Browser URL copied")),
            failureTitle: m(msg("Failed to copy browser URL")),
          };
    }
    case "pull-request": {
      const url = surface.url?.trim() ?? "";
      return url.length === 0 ? "wait" : pullRequestCopyTarget(url, m);
    }
    case "issue": {
      const url = surface.url?.trim() ?? "";
      return url.length === 0 ? "wait" : issueCopyTarget(url, m);
    }
    case "file":
      return surface.attachment || surface.path.trim().length === 0
        ? null
        : filePathCopyTarget(surface.path, input.workspaceRoot, m);
    case "files": {
      const root = input.workspaceRoot.trim();
      if (root.length === 0) return null;
      const value = formatFilePathForClipboard(root);
      return {
        kind: "folder",
        value,
        description: value,
        paletteTitle: m(msg("Copy folder path")),
        keywords: ["copy", "folder", "directory", "path", "files", "reference"],
        successTitle: m(msg("Folder path copied")),
        failureTitle: m(msg("Failed to copy folder path")),
      };
    }
    case "diff": {
      const sha = surface.commitSha?.trim() ?? "";
      return sha.length === 0
        ? null
        : {
            kind: "commit",
            value: sha,
            description: sha,
            paletteTitle: m(msg("Copy commit SHA")),
            keywords: ["copy", "commit", "sha", "hash", "diff", "reference"],
            successTitle: m(msg("Commit SHA copied")),
            failureTitle: m(msg("Failed to copy commit SHA")),
          };
    }
    case "thread":
      return threadCopyTarget(
        threadChipCopyTarget(
          { environmentId: surface.environmentId, threadId: surface.threadId },
          surface.title,
          HOSTED_APP_URL,
          m,
        ),
        m,
      );
    case "other":
      return null;
  }
}

/** The toast a copy shows; the next copy replaces it, as apps/web's activeCopyFeedbackToastId. */
export const COPY_REFERENCE_TOAST_ID = "copy-reference";

/** apps/web's copyActiveReference with `notifySuccess`: copies, then names what it copied. */
export class CopyReference extends Command.Service<CopyReference>()("t3/CopyReference", {
  args: { target: CopyReferenceTarget },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* Effect.serviceOption(SidebarApi.SidebarApi);
      const toaster = yield* Effect.serviceOption(Toaster);
      const toast = (toast: Parameters<Toaster["Service"]["add"]>[0]) =>
        Option.match(toaster, { onNone: () => Effect.void, onSome: (t) => t.add(toast) });
      return ({ target }) =>
        Option.match(api, {
          onNone: () => Effect.succeed(Component.noop),
          onSome: (api) =>
            api
              .copyWithContext(
                target.value,
                target.fragment === undefined
                  ? null
                  : encodeComposerContextFragment(target.fragment),
              )
              .pipe(
                Effect.andThen(
                  toast({
                    id: COPY_REFERENCE_TOAST_ID,
                    type: "success",
                    title: target.successTitle,
                    description: target.description,
                    timeout: 2_500,
                  }),
                ),
                Effect.catch((error) =>
                  toast({
                    id: COPY_REFERENCE_TOAST_ID,
                    type: "error",
                    title: target.failureTitle,
                    description: error.message,
                  }),
                ),
                Effect.as(Component.noop),
              ),
        });
    }),
  );
}
