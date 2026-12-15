import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import { Command, Component } from "effect/ui";
import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import { failureReason } from "../../lib/failureReason.ts";
import { storedJson } from "../../lib/storage.ts";
import type { ProjectItem } from "../../model.ts";
import { AppRoute, DraftId } from "../../routes.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as Environments from "../../services/Environments.ts";
import * as PreviewApi from "../../services/PreviewApi.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Confirmations } from "../../ui/Confirmations.ts";
import { Toaster } from "../../ui/Toaster.ts";
import { draftSessionStore } from "../newThread/draftSession.ts";
import { rightPanelFrontKind, rightPanelStorageKey } from "../panel/panelFront.ts";
import { AppMessage } from "./appSchema.ts";

// apps/web DesktopWebLinkCoordinator: links the OS hands the desktop app. A pairing link adds a
// backend once the user confirms its host, a prompt link opens its page, a pull request link its
// page, and anything else the in-app browser.

/**
 * The pull request page a link opens when pull request links open in the app and a project
 * reads its repository; null otherwise.
 */
export function desktopPullRequestRoute(input: {
  readonly url: string;
  readonly projects: ReadonlyArray<ProjectItem>;
  readonly primaryEnvironmentId: EnvironmentId | null;
}): AppRoute | null {
  const target = resolveChangeRequestLinkTarget({
    url: input.url,
    projects: input.projects,
    configLoaded: () => true,
    primaryEnvironmentId: input.primaryEnvironmentId,
    lendHostProject: false,
  });
  if (target === null) return null;
  return AppRoute.PullRequests({
    search: {
      involvement: "all",
      state: "all",
      repository: target.repository,
      number: target.number,
      ...(target.host === undefined ? {} : { selectedHost: target.host }),
      selectedProjectId: target.project.id,
      selectedEnvironmentId: target.project.environmentId,
    },
  });
}

const pairedUrls = new Set<string>();

// The origin keeps the scheme visible, so a plain HTTP backend is not mistaken for HTTPS.
const pairingOrigin = (pairingUrl: string): string | null => {
  try {
    return new URL(resolveRemotePairingTarget({ pairingUrl }).httpBaseUrl).origin;
  } catch {
    return null;
  }
};

/** apps/web's pairFromLink: any page can open a pairing link, so the host is confirmed first. */
export class PairFromWebLink extends Command.Service<PairFromWebLink>()("t3/app/PairFromWebLink", {
  args: { pairingUrl: Schema.String, locale: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const confirmations = yield* Confirmations;
      const environments = yield* Environments.Environments;
      const toaster = yield* Toaster;
      return ({ pairingUrl, locale }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const failed = (cause: unknown) =>
            toaster.add({
              id: `pair-web-link:${pairingUrl}`,
              type: "error",
              title: m(msg("Could not add backend")),
              description: failureReason(cause) || m(msg("Failed to add backend.")),
            });
          // A repeated click would only ask again and then fail on the spent one-time token.
          if (pairedUrls.has(pairingUrl)) return;
          const origin = pairingOrigin(pairingUrl);
          if (origin === null) {
            yield* failed(m(msg("Failed to add backend.")));
            return;
          }
          const confirmed = yield* confirmations.ask({
            title: m(msg`Add the backend at ${{ origin }}?`),
          });
          if (!confirmed) return;
          yield* environments.add({ pairingUrl }).pipe(
            Effect.matchEffect({
              onFailure: failed,
              onSuccess: () => {
                pairedUrls.add(pairingUrl);
                return toaster.add({
                  id: `pair-web-link:${pairingUrl}`,
                  type: "success",
                  title: m(msg("Backend added")),
                  description: m(
                    msg("The environment is saved and will reconnect on app startup."),
                  ),
                });
              },
            }),
          );
        });
    }),
  );
}

const fileUrlPath = (url: string): string | null => {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return null;
  }
};

const SavedPreviewPanel = Schema.Struct({
  environmentId: Schema.optional(Schema.String),
  surfaces: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      kind: Schema.Literal("preview"),
      path: Schema.String,
      revealLine: Schema.Number,
    }),
  ),
  activeId: Schema.String,
});

/**
 * apps/web's openInBrowser: the thread on screen takes the page when its right panel shows the
 * browser; otherwise a scratch thread starts for it with the panel maximized. A file is served by
 * this machine's environment; a webpage follows the thread on screen.
 */
export class OpenWebLinkInBrowser extends Command.Service<OpenWebLinkInBrowser>()(
  "t3/app/OpenWebLinkInBrowser",
  {
    args: {
      url: Schema.String,
      locale: Schema.String,
      primaryEnvironmentId: Schema.NullOr(EnvironmentId),
      /** The thread on screen and whether its right panel is open. */
      active: Schema.NullOr(
        Schema.Struct({
          environmentId: EnvironmentId,
          threadId: ThreadId,
          panelOpen: Schema.Boolean,
          /** Its environment offers a scratch folder to start a thread in. */
          scratch: Schema.Boolean,
        }),
      ),
      /** Where a thread without a project starts when the thread on screen can't host one. */
      scratchEnvironmentId: Schema.NullOr(EnvironmentId),
    },
    success: Schema.Union([AppMessage, Component.Noop]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const toaster = yield* Toaster;
      const services = yield* EnvironmentServices.EnvironmentServices;
      const root = yield* Effect.context<ThreadApi.ThreadApi | PreviewApi.PreviewApi>();
      const inEnvironment = <A, E>(
        environmentId: EnvironmentId,
        effect: Effect.Effect<A, E, ThreadApi.ThreadApi | PreviewApi.PreviewApi>,
      ) =>
        Effect.flatMap(services.primaryId, (primaryId) =>
          environmentId === primaryId
            ? Effect.provideContext(effect, root)
            : Effect.provide(effect, services.get(environmentId)),
        );
      return ({ url, locale, primaryEnvironmentId, active, scratchEnvironmentId }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const failed = (description: string) =>
            toaster
              .add({
                id: `web-link:${url}`,
                type: "error",
                title: m(msg("Could not open the link")),
                description,
              })
              .pipe(Effect.as(Component.noop));
          const isFile = url.startsWith("file:");
          const filePath = isFile ? fileUrlPath(url) : null;
          if (isFile && (filePath === null || primaryEnvironmentId === null)) {
            return yield* failed(url);
          }
          const showsBrowser =
            active !== null &&
            active.panelOpen &&
            (filePath === null || active.environmentId === primaryEnvironmentId) &&
            (yield* rightPanelFrontKind(active.threadId)) === "preview";
          const environmentId =
            filePath !== null
              ? primaryEnvironmentId
              : active !== null && active.scratch
                ? active.environmentId
                : scratchEnvironmentId;
          const thread: ScopedThreadRef | null = showsBrowser
            ? { environmentId: active.environmentId, threadId: active.threadId }
            : environmentId === null
              ? null
              : { environmentId, threadId: ThreadId.make(SecureRandom.uuidV4Unsafe()) };
          if (thread === null) return yield* failed(url);
          const opened = yield* inEnvironment(
            thread.environmentId,
            Effect.gen(function* () {
              const pageUrl =
                filePath === null
                  ? url
                  : yield* Effect.flatMap(ThreadApi.ThreadApi, (api) =>
                      api.absoluteAssetUrl({
                        _tag: "media-file",
                        threadId: thread.threadId,
                        path: filePath,
                      }),
                    );
              const preview = yield* PreviewApi.PreviewApi;
              return yield* preview.open({ threadId: thread.threadId, url: pageUrl });
            }),
          ).pipe(Effect.result);
          if (opened._tag === "Failure") {
            const error = opened.failure;
            return yield* failed(
              error._tag === "PreviewRequestError"
                ? PreviewApi.previewErrorText(error)
                : error.message,
            );
          }
          const tabId = opened.success.tabId;
          if (showsBrowser) return AppMessage.OpenedWebLinkInThread({ thread, tabId });
          const draftId = DraftId.make(SecureRandom.uuidV4Unsafe());
          yield* draftSessionStore(draftId).set({
            environmentId: thread.environmentId,
            projectId: null,
            scratch: true,
            pickedModel: null,
            extraModels: [],
            interactionMode: "default",
            runtimeMode: null,
            envMode: "local",
            selectedBranch: null,
            startFromOrigin: false,
            worktreePath: null,
            worktreeRepositories: null,
            environmentSelection: null,
            loadBalancedEnvironmentId: null,
            threadId: thread.threadId,
          });
          const surfaceId = `browser:${tabId}`;
          yield* storedJson(rightPanelStorageKey(thread.threadId), SavedPreviewPanel).set({
            environmentId: thread.environmentId,
            surfaces: [{ id: surfaceId, kind: "preview", path: tabId, revealLine: 0 }],
            activeId: surfaceId,
          });
          return AppMessage.OpenedWebLinkDraft({ draftId, thread });
        });
    }),
  );
}
