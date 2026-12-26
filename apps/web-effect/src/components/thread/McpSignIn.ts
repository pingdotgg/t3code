import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, type M } from "gt-i18n";
import { Check, Copy, ExternalLink, Globe } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { environmentRouter } from "../../queries/environment.ts";
import { LiveMcpGatewayServers, LiveMcpSignedInAt } from "../../queries/LiveMcpServers.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { McpToolsTag } from "../../queries/settings/GetMcpTools.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import * as DesktopHost from "../../services/DesktopHost.ts";
import * as ServerSettingsApi from "../../services/ServerSettingsApi.ts";
import * as ThreadApi from "../../services/ThreadApi.ts";
import { Button, Dialog, InlineButton, Input, LucideIcon, Toast } from "../../ui/index.ts";
import { focusedClipboard } from "../../lib/ownerWindow.ts";

const Phase = Schema.Literals(["idle", "starting", "ready", "finishing", "failed"]);

export const McpSignInMessage = UiSchema.TaggedEnum({
  PressedSignIn: {},
  Started: { attempt: Schema.Number, url: Schema.NullOr(Schema.String) },
  Failed: { attempt: Schema.Number, message: Schema.String },
  Finished: { attempt: Schema.Number },
  UpdatedCallbackUrl: { value: Schema.String },
  SubmittedCallbackUrl: {},
  PressedOpenPage: {},
  PressedCopyLink: {},
  CopiedLink: {},
  ElapsedCopyFeedback: { copy: Schema.Number },
  Closed: {},
  PressedDontAskAgain: {},
  SavedDontAskAgain: {},
  FailedDontAskAgain: { message: Schema.String },
});
type McpSignInMessage = typeof McpSignInMessage.Type;

const props = Schema.Struct({
  server: Schema.String,
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  /** When the environment raised the notice, in epoch milliseconds. */
  noticeAt: Schema.Number,
  /** An agent just added the server for the user: a card, not an action on the notice's row. */
  requested: Schema.Boolean,
  /** Absent on the guest page, which can't sign anything in. */
  environmentId: Schema.optional(EnvironmentId),
  readOnly: Schema.Boolean,
  /** False leaves out "Don't ask again", as apps/web's Settings → Tools sign-in. */
  dismissable: Schema.optional(Schema.Boolean),
});

const signInArgs = {
  server: Schema.String,
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  /** Which press this answers: a result for a closed or restarted sign-in changes nothing. */
  attempt: Schema.Number,
};

export class StartSignIn extends Command.Service<StartSignIn>()("t3/thread/McpSignInStart", {
  args: signInArgs,
  success: McpSignInMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ attempt, ...input }) =>
        api.mcpSignInStart(input).pipe(
          Effect.match({
            onSuccess: (result) =>
              McpSignInMessage.Started({ attempt, url: result.authorizationUrl }),
            onFailure: (error) =>
              McpSignInMessage.Failed({ attempt, message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

export class CompleteSignIn extends Command.Service<CompleteSignIn>()(
  "t3/thread/McpSignInComplete",
  {
    args: { ...signInArgs, callbackUrl: Schema.String },
    success: McpSignInMessage,
    // A sign-in through the gateway changes the server's state and icon too.
    invalidates: () => [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ThreadApi.ThreadApi;
      return ({ attempt, ...input }) =>
        api.mcpSignInComplete(input).pipe(
          Effect.match({
            onSuccess: () => McpSignInMessage.Finished({ attempt }),
            onFailure: (error) =>
              McpSignInMessage.Failed({ attempt, message: ThreadApi.threadApiErrorText(error) }),
          }),
        );
    }),
  );
}

export const OpenPage = Command.make(
  "t3/thread/McpSignInOpenPage",
  { args: { url: Schema.String } },
  ({ url }) =>
    Effect.sync(() => {
      window.open(url, "_blank", "noopener,noreferrer");
      return Component.noop;
    }),
);

export const CopyLink = Command.make(
  "t3/thread/McpSignInCopyLink",
  { args: { url: Schema.String } },
  ({ url }) =>
    Effect.promise(() =>
      focusedClipboard()
        .writeText(url)
        .catch(() => undefined),
    ).pipe(Effect.as(Component.noop)),
);

/** apps/web's "Don't ask again": new threads on the environment stop showing the notice. */
export class DismissSignInNotices extends Command.Service<DismissSignInNotices>()(
  "t3/thread/McpSignInDismissNotices",
  {
    args: { environmentId: EnvironmentId, servers: Schema.Array(Schema.String) },
    success: McpSignInMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ServerSettingsApi.ServerSettingsApi>();
      return ({ environmentId, servers }) =>
        route
          .effect(
            environmentId,
            Effect.flatMap(Effect.service(ServerSettingsApi.ServerSettingsApi), (api) =>
              api.updateServerSettings({ dismissedMcpSignIns: [...servers] }),
            ),
          )
          .pipe(
            Effect.match({
              onSuccess: () => McpSignInMessage.SavedDontAskAgain(),
              onFailure: (error) =>
                McpSignInMessage.FailedDontAskAgain({
                  message:
                    error._tag === "ServerSettingsUpdateError"
                      ? ServerSettingsApi.serverSettingsErrorText(error)
                      : error.message,
                }),
            }),
          );
    }),
  );
}

/** apps/web's shell.openExternal: the desktop opens the system browser, a page a new tab. */
class OpenSignInPage extends Command.Service<OpenSignInPage>()("t3/thread/McpSignInOpenExternal", {
  args: { url: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ url }) =>
        host.openExternal(url).pipe(
          Effect.asVoid,
          Effect.catchTags({
            DesktopHostUnavailableError: () =>
              Effect.sync(() => {
                window.open(url, "_blank", "noopener,noreferrer");
              }),
          }),
          Effect.ignore,
        );
    }),
  );
}

const CopySignInLink = Command.make(
  "t3/thread/McpSignInCopySignInLink",
  { args: { url: Schema.String } },
  ({ url }) =>
    Effect.tryPromise({
      try: () => focusedClipboard().writeText(url),
      catch: () => "copy-failed" as const,
    }).pipe(
      Effect.match({
        onSuccess: () => McpSignInMessage.CopiedLink(),
        onFailure: () => Component.noop,
      }),
    ),
);

// apps/web useCopyToClipboard's default timeout.
const WaitBeforeCopyReset = Command.make(
  "t3/thread/McpSignInWaitBeforeCopyReset",
  { args: { copy: Schema.Number } },
  ({ copy }) =>
    Effect.sleep("2 seconds").pipe(Effect.as(McpSignInMessage.ElapsedCopyFeedback({ copy }))),
);

type H = Html.H<McpSignInMessage>;

/** apps/web McpServerIcon: the server's own icon, else a globe. */
const serverIcon = (h: H, icon: string | undefined, size: "size-4" | "size-5") =>
  icon === undefined
    ? h.span
        .class("inline-flex shrink-0 text-muted-foreground")
        .children(LucideIcon(h, Globe, { size: size === "size-4" ? 16 : 20 }))
    : h.img.attr("src", icon).attr("alt", "").class("shrink-0 rounded-sm", size);

interface DialogState {
  readonly phase: typeof Phase.Type;
  readonly url: string | null;
  readonly message: string;
  readonly callbackUrl: string;
  readonly copied: boolean;
}

/** apps/web useMcpSignInDialog's dialog: approve in a browser, then paste where it landed. */
const signInDialog = (h: H, m: M, server: string, model: DialogState) =>
  Dialog.Root(h, {
    key: "mcp-sign-in",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => McpSignInMessage.Closed() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "default",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg`Sign in to ${{ server }}`)),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Approve access in your browser. It then opens a page that may not load: copy that page's address and paste it here.",
                ),
              ),
            ),
          ),
          Dialog.Panel(h).children(
            model.phase === "starting" &&
              h.p.class("text-sm text-muted-foreground").children(m(msg("Starting the sign-in…"))),
            model.url !== null &&
              h.form
                .attr("id", "mcp-sign-in-form")
                .class("grid gap-4")
                .on("submit", () => McpSignInMessage.SubmittedCallbackUrl(), {
                  preventDefault: true,
                })
                .children(
                  h.div.class("flex flex-wrap gap-2").children(
                    Button(h, {
                      variant: "outline",
                      size: "sm",
                      onPress: McpSignInMessage.PressedOpenPage(),
                    }).children(
                      LucideIcon(h, ExternalLink, { size: 16 }),
                      m(msg("Open sign-in page")),
                    ),
                    Button(h, {
                      variant: "ghost",
                      size: "sm",
                      onPress: McpSignInMessage.PressedCopyLink(),
                    }).children(
                      LucideIcon(h, model.copied ? Check : Copy, { size: 16 }),
                      m(msg("Copy link")),
                    ),
                  ),
                  h.label.class("grid gap-1.5 text-sm").children(
                    m(msg("Address of the page your browser opened")),
                    // Browsers can hide `http://`, which the environment adds back.
                    Input(h, {
                      value: model.callbackUrl,
                      disabled: model.phase === "finishing",
                      onUpdate: (value) => McpSignInMessage.UpdatedCallbackUrl({ value }),
                    })
                      .attr("inputmode", "url")
                      .attr("autocomplete", "off")
                      .attr("spellcheck", "false")
                      .attr("maxlength", "16384"),
                  ),
                ),
            model.phase === "failed" &&
              h.p
                .attr("role", "alert")
                .class("mt-3 text-sm text-destructive-foreground")
                .children(model.message),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, { variant: "outline", onPress: McpSignInMessage.Closed() }).children(
              m(msg("Cancel")),
            ),
            model.url === null && model.phase === "failed"
              ? Button(h, { onPress: McpSignInMessage.PressedSignIn() }).children(
                  m(msg("Try again")),
                )
              : Button(h, {
                  type: "submit",
                  disabled:
                    model.url === null ||
                    model.phase === "finishing" ||
                    model.callbackUrl.trim().length === 0,
                })
                  .attr("form", "mcp-sign-in-form")
                  .children(m(msg("Finish sign-in"))),
          ),
        ],
      }),
  });

const closed = { phase: "idle" as const, url: null, message: "", callbackUrl: "", active: null };

/** apps/web's done: the dialog closes and a toast says the server is signed in. */
const signedInToast = (m: M, server: string) =>
  Toast.add({
    id: `mcp-sign-in:${server}`,
    variant: "success",
    title: m(msg`Signed in to ${{ server }}`),
  });

/**
 * apps/web McpSignInAction and McpSignInCard: signs an MCP server in from the notice that says it
 * needs one. The agent keeps the credential, or T3 does when the Labs MCP gateway serves the
 * server. A notice that finishes a server an agent just added draws as a card with the server's
 * icon and address, settling into a quiet row once the server is signed in.
 */
export const McpSignIn = Html.component({
  name: "McpSignIn",
  props,
  model: Schema.Struct({
    phase: Phase,
    url: Schema.NullOr(Schema.String),
    message: Schema.String,
    callbackUrl: Schema.String,
    attempt: Schema.Number,
    /**
     * The session the open sign-in runs in. Another thread may report the same failure while the
     * browser is open, so the dialog keeps finishing where it started.
     */
    active: Schema.NullOr(
      Schema.Struct({ threadId: ThreadId, providerThreadId: ProviderThreadId }),
    ),
    /** The latest copy of the link, while its check still shows; 0 when none does. */
    copied: Schema.Number,
  }),
  message: McpSignInMessage,
  reads: { i18n: I18n },
  queries: {
    grants: {
      query: GetSessionGrants,
      args: ({ props }) =>
        props.readOnly || props.environmentId === undefined
          ? undefined
          : { environmentId: props.environmentId },
      restore: false,
    },
    // The servers whose notice is turned off, for "Don't ask again" on the notice's row.
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.readOnly || props.requested || props.environmentId === undefined
          ? undefined
          : { environmentId: props.environmentId },
      restore: false,
    },
    signedInAt: {
      query: LiveMcpSignedInAt,
      args: ({ props }) =>
        props.environmentId === undefined
          ? undefined
          : { environmentId: props.environmentId, threadId: props.threadId, server: props.server },
      restore: false,
    },
    // The icon and address Settings → Tools shows; absent for a server only the agent configures.
    gateway: {
      query: LiveMcpGatewayServers,
      args: ({ props }) =>
        props.requested && props.environmentId !== undefined
          ? { environmentId: props.environmentId }
          : undefined,
      restore: false,
    },
  },
})
  .make({
    init: () => ({ ...closed, attempt: 0, copied: 0 }),
    update: {
      PressedSignIn: ($) => {
        const attempt = $.model.attempt + 1;
        const active =
          $.model.phase !== "idle" && $.model.active !== null
            ? $.model.active
            : { threadId: $.props.threadId, providerThreadId: $.props.providerThreadId };
        return $.evolve({ ...closed, phase: "starting" as const, attempt, active }).run(
          StartSignIn.make({ server: $.props.server, ...active, attempt }),
        );
      },
      Started: ($, { attempt, url }) => {
        if (attempt !== $.model.attempt) return $;
        if (url !== null) return $.evolve({ phase: () => "ready" as const, url: () => url });
        return $.evolve({ ...closed, attempt: attempt + 1 }).send(
          Toast.Owner,
          signedInToast(messagesFor($.reads.i18n.locale), $.props.server),
        );
      },
      Failed: ($, { attempt, message }) =>
        attempt === $.model.attempt
          ? $.evolve({ phase: () => "failed" as const, message: () => message })
          : $,
      Finished: ($, { attempt }) =>
        attempt === $.model.attempt
          ? $.evolve({ ...closed, attempt: attempt + 1 }).send(
              Toast.Owner,
              signedInToast(messagesFor($.reads.i18n.locale), $.props.server),
            )
          : $,
      UpdatedCallbackUrl: ($, { value }) => $.evolve({ callbackUrl: () => value }),
      SubmittedCallbackUrl: ($) => {
        const callbackUrl = $.model.callbackUrl.trim();
        const active = $.model.active;
        if (
          active === null ||
          callbackUrl.length === 0 ||
          $.model.url === null ||
          $.model.phase === "finishing"
        ) {
          return $;
        }
        return $.evolve({ phase: () => "finishing" as const }).run(
          CompleteSignIn.make({
            server: $.props.server,
            ...active,
            attempt: $.model.attempt,
            callbackUrl,
          }),
        );
      },
      PressedOpenPage: ($) => ($.model.url ? $.run(OpenSignInPage.make({ url: $.model.url })) : $),
      PressedCopyLink: ($) => ($.model.url ? $.run(CopySignInLink.make({ url: $.model.url })) : $),
      CopiedLink: ($) => {
        const copy = $.model.copied + 1;
        return $.evolve({ copied: () => copy }).run(WaitBeforeCopyReset.make({ copy }));
      },
      ElapsedCopyFeedback: ($, { copy }) =>
        $.model.copied === copy ? $.evolve({ copied: () => 0 }) : $,
      Closed: ($) => $.evolve({ ...closed, attempt: $.model.attempt + 1 }),
      PressedDontAskAgain: ($) => {
        const dismissed = Option.getOrNull(AsyncResult.value($.queries.config))?.settings
          .dismissedMcpSignIns;
        const environmentId = $.props.environmentId;
        return environmentId === undefined ||
          dismissed === undefined ||
          dismissed.includes($.props.server)
          ? $
          : $.run(
              DismissSignInNotices.make({
                environmentId,
                servers: [...dismissed, $.props.server],
              }),
            );
      },
      SavedDontAskAgain: ($) => $,
      FailedDontAskAgain: ($, { message }) =>
        $.send(
          Toast.Owner,
          Toast.add({
            id: `mcp-sign-in-dismiss:${$.props.server}`,
            variant: "error",
            title: message,
          }),
        ),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { server } = h.props;
      const allowed =
        !h.props.readOnly &&
        grantsScope(
          Option.getOrNull(AsyncResult.value(h.queries.grants)),
          AuthProvidersManageScope,
        );
      const signedInAt = Option.getOrNull(AsyncResult.value(h.queries.signedInAt));
      // A notice newer than the sign-in means the server needs one again.
      const signedInHere = signedInAt !== null && h.props.noticeAt <= signedInAt;
      const dialog =
        model.phase !== "idle" &&
        signInDialog(h, m, server, { ...model, copied: model.copied !== 0 });

      if (!h.props.requested) {
        if (!allowed) return h.span.class("contents");
        const grants = Option.getOrNull(AsyncResult.value(h.queries.grants));
        const dismissed = Option.getOrNull(AsyncResult.value(h.queries.config))?.settings
          .dismissedMcpSignIns;
        // "Don't ask again" stops the notice in new threads on this environment, until the
        // server is signed in.
        const canDismiss =
          h.props.dismissable !== false &&
          grantsScope(grants, AuthSettingsWriteScope) &&
          dismissed !== undefined &&
          !dismissed.includes(server);
        return h.span.class("contents").children(
          signedInHere
            ? h.span.class("shrink-0 text-sm text-success-foreground").children(m(msg("Signed in")))
            : InlineButton(h, { onPress: McpSignInMessage.PressedSignIn() })
                .attr("aria-label", m(msg`Sign in to ${{ server }}`))
                .class("shrink-0")
                .children(m(msg("Sign in"))),
          !signedInHere &&
            canDismiss &&
            InlineButton(h, { onPress: McpSignInMessage.PressedDontAskAgain() })
              .attr("aria-label", m(msg`Don't ask to sign in to ${{ server }} again`))
              .class("shrink-0")
              .children(m(msg("Don't ask again"))),
          dialog,
        );
      }

      const gateway = Option.getOrNull(AsyncResult.value(h.queries.gateway));
      const listed = gateway?.servers.find((candidate) => candidate.name === server);
      // Another client may have signed T3 in. That grant serves this thread only through the gateway.
      const signedIn =
        signedInHere || (gateway?.enabled === true && listed?.signIn === "signed-in");

      if (signedIn || !allowed) {
        // apps/web WorkLogRow: a row on its own, its icon in the row's 24px lane.
        return h.div
          .attr("data-v2-item-type", "system_notice")
          .class(
            "group/timeline-row relative w-full min-w-0 rounded-md px-0.5 py-0.5 text-left transition-colors",
          )
          .children(
            h.div
              .class(
                "flex min-h-6 min-w-0 items-center gap-1.5 text-sm leading-relaxed select-none [&_*]:select-none",
              )
              .children(
                h.div.class("flex min-w-0 flex-1 items-baseline gap-1.5").children(
                  h.span
                    .class("relative w-6 shrink-0 leading-0")
                    .children(
                      h.span
                        .class("inline-block size-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]")
                        .children(
                          h.span
                            .class("flex size-full items-center justify-center")
                            .children(serverIcon(h, listed?.icon, "size-4")),
                        ),
                    ),
                  h.div
                    .class("min-w-0 flex-1 truncate text-secondary-label [&_*]:whitespace-nowrap")
                    .children(
                      h.span
                        .class("flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground")
                        .children(
                          h.span
                            .class("truncate")
                            .children(
                              signedIn
                                ? m(msg`Signed in to ${{ server }}`)
                                : m(msg`${{ server }} needs a sign-in in T3 Code`),
                            ),
                          signedIn &&
                            h.span
                              .attr("aria-hidden", "true")
                              .class("inline-flex shrink-0 text-success-foreground")
                              .children(LucideIcon(h, Check, { size: 14 })),
                        ),
                    ),
                ),
              ),
            dialog,
          );
      }

      return h.div
        .attr("data-v2-item-type", "system_notice")
        .class("flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4")
        .children(
          h.div.class("flex min-w-0 items-center gap-3").children(
            h.span
              .class(
                "flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background",
              )
              .children(serverIcon(h, listed?.icon, "size-5")),
            h.div
              .class("flex min-w-0 flex-1 flex-col gap-0.5")
              .children(
                h.p
                  .class("truncate text-sm font-medium text-foreground")
                  .children(m(msg`Sign in to ${{ server }}`)),
                listed?.summary &&
                  h.p
                    .attr("dir", "auto")
                    .class("truncate text-xs text-muted-foreground")
                    .children(listed.summary),
              ),
            Button(h, { size: "xs", onPress: McpSignInMessage.PressedSignIn() })
              .class("shrink-0")
              .children(m(msg("Sign in"))),
          ),
          h.p
            .class("text-sm text-muted-foreground")
            .children(
              m(
                msg(
                  "The agent needs this sign-in to use the server. You'll finish it in your browser.",
                ),
              ),
            ),
          dialog,
        );
    },
  })
  .pipe(
    Component.provide([
      StartSignIn.layer,
      CompleteSignIn.layer,
      OpenSignInPage.layer,
      DismissSignInNotices.layer,
      LiveServerConfig.layer,
      GetSessionGrants.layer,
      LiveMcpSignedInAt.layer,
      LiveMcpGatewayServers.layer,
    ]),
  );
