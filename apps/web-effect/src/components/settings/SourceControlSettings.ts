import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  boundIssueTrackerScopes,
  hasIssueTrackerTeams,
  issueTrackerBindInput,
  issueTrackerBindingFor,
  issueTrackerBindings,
  issueTrackerScopeOptions,
  issueTrackerSummary,
} from "@t3tools/client-runtime/state/issue-trackers";
import {
  IssueTrackerBindProjectInput,
  IssueTrackerConnectInput,
  ProjectId,
  ProviderInstanceId,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts";
import { sourceControlInstallHintText } from "@t3tools/client-runtime/contract-labels";
import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import type { ProjectItem } from "../../model.ts";
import {
  Badge,
  Button,
  Checkbox,
  Collapsible,
  Input,
  LinkButton,
  inlineButtonClass,
  LucideIcon,
  Settings,
  Skeleton,
  Switch,
  Textarea,
  Tooltip,
} from "../../ui/index.ts";
import { Check, Copy, ExternalLink, Eye, EyeOff } from "lucide";

import appIconUrl from "../../../../../assets/prod/t3-black-web-apple-touch-180.png";
import { Icons } from "../Icons.ts";
import {
  AgentsEnvironmentTag,
  AgentsSettingsPatch,
  AgentsSourceControlTag,
  type AgentsSourceControlItem,
} from "../../domain/settings/AgentsModel.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { GetAgentsSourceControl } from "../../queries/settings/GetAgentsSourceControl.ts";
import { AgentsBanner } from "./AgentsSettingsUi.ts";
import { GetIssueTrackers } from "../../queries/settings/GetIssueTrackers.ts";
import { GetSourceControlSettings } from "../../queries/settings/GetSourceControlSettings.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import {
  groupHostAccounts,
  hasToken,
  hostSettingsFields,
  isOffered,
  MERGE_METHODS,
  nextHostAccountChoices,
  sourceControlDefinition,
  redactedPlaceholder,
  WRITING_MODES,
} from "./AgentsSourceControlLogic.ts";
import { IssueTrackerIconImage, SourceControlIconImage } from "./AgentsSourceControlIcons.ts";
import {
  AgentsIssueTrackersTag,
  AgentsSignInPrompt,
  AgentsSourceControlPatch,
  AgentsSourceControlSettingsTag,
  SOURCE_CONTROL_INHERITANCE_KEYS,
  type AgentsModelChoice,
  type AgentsSourceControlSettings,
} from "../../domain/settings/AgentsSourceControlModel.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";

class RescanSourceControl extends Command.Service<RescanSourceControl>()(
  "settings-agents/RescanSourceControl",
  { args: {}, success: Component.Noop, invalidates: () => [AgentsSourceControlTag] },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(Component.noop)));
}

const SignIn = Schema.Struct({
  status: Schema.Literals(["idle", "starting", "waiting", "failed"]),
  host: Schema.String,
  prompt: Schema.NullOr(AgentsSignInPrompt),
  message: Schema.NullOr(Schema.String),
});
type SignIn = typeof SignIn.Type;

const TokenDraft = Schema.Struct({ host: Schema.String, token: Schema.String });

class SaveSourceControlSettings extends Command.Service<SaveSourceControlSettings>()(
  "settings/SourceControlSettings/SaveSourceControlSettings",
  {
    args: { patch: AgentsSourceControlPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsSourceControlSettingsTag, AgentsSourceControlTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.saveSourceControlSettings(patch).pipe(Effect.asVoid);
    }),
  );
}

class StartSourceControlSignIn extends Command.Service<StartSourceControlSignIn>()(
  "settings/SourceControlSettings/StartSourceControlSignIn",
  {
    args: { provider: Schema.String, host: Schema.String },
    success: AgentsSignInPrompt,
    error: SettingsAgentsApi.SettingsAgentsError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return (input) => api.startSourceControlSignIn(input);
    }),
  );
}

class WaitSourceControlSignIn extends Command.Service<WaitSourceControlSignIn>()(
  "settings/SourceControlSettings/WaitSourceControlSignIn",
  {
    args: { provider: Schema.String, host: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsSourceControlSettingsTag, AgentsSourceControlTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return (input) => api.waitSourceControlSignIn(input).pipe(Effect.asVoid);
    }),
  );
}

class CancelSourceControlSignIn extends Command.Service<CancelSourceControlSignIn>()(
  "settings/SourceControlSettings/CancelSourceControlSignIn",
  { args: { provider: Schema.String, host: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return (input) =>
        api.cancelSourceControlSignIn(input).pipe(Effect.ignore, Effect.as(Component.noop));
    }),
  );
}

class CopySourceControlText extends Command.Service<CopySourceControlText>()(
  "settings/SourceControlSettings/CopySourceControlText",
  { args: { text: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ text }) => api.copyText(text).pipe(Effect.ignore, Effect.as(Component.noop));
    }),
  );
}

class ConnectIssueTracker extends Command.Service<ConnectIssueTracker>()(
  "settings/SourceControlSettings/ConnectIssueTracker",
  {
    args: { input: IssueTrackerConnectInput },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsIssueTrackersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ input }) => api.connectIssueTracker(input).pipe(Effect.asVoid);
    }),
  );
}

class BindIssueTrackerProject extends Command.Service<BindIssueTrackerProject>()(
  "settings/SourceControlSettings/BindIssueTrackerProject",
  {
    args: { input: IssueTrackerBindProjectInput },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsIssueTrackersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ input }) => api.bindIssueTrackerProject(input).pipe(Effect.asVoid);
    }),
  );
}

class SaveAgentsSettings extends Command.Service<SaveAgentsSettings>()(
  "settings/SourceControlSettings/SaveAgentsSettings",
  {
    args: { patch: AgentsSettingsPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.updateSettings(patch).pipe(Effect.asVoid);
    }),
  );
}

const SourceControlSettingsMessage = UiSchema.TaggedEnum({
  PressedRescan: {},
  ToggledOffered: { kind: Schema.String, offered: Schema.Boolean },
  ToggledDetails: { key: Schema.String },
  ChangedTokenHost: { kind: Schema.String, host: Schema.String },
  ChangedToken: { kind: Schema.String, token: Schema.String },
  PressedSaveToken: { kind: Schema.String },
  PressedRemoveToken: { kind: Schema.String },
  ToggledHostEnabled: { kind: Schema.String, host: Schema.String, enabled: Schema.Boolean },
  PickedHostAccount: { kind: Schema.String, host: Schema.String, account: Schema.String },
  ToggledRevealAccounts: { kind: Schema.String },
  ChangedHostField: { kind: Schema.String, key: Schema.String, value: Schema.String },
  PressedRemoveHostSettings: { kind: Schema.String },
  PressedAppSignIn: { kind: Schema.String, host: Schema.String },
  CompletedStartSignIn: {
    kind: Schema.String,
    prompt: Schema.NullOr(AgentsSignInPrompt),
    error: Schema.NullOr(Schema.String),
  },
  CompletedWaitSignIn: { kind: Schema.String, error: Schema.NullOr(Schema.String) },
  PressedCancelSignIn: { kind: Schema.String },
  PressedSignOut: { kind: Schema.String, host: Schema.String },
  PressedCopySignInCode: { code: Schema.String },
  ChangedTrackerCredential: { key: Schema.String, value: Schema.String },
  PressedConnectTracker: { key: Schema.String },
  PressedDisconnectTracker: { key: Schema.String },
  PressedAddTrackerAccount: { key: Schema.String },
  ToggledTrackerScope: {
    key: Schema.String,
    projectId: ProjectId,
    scope: Schema.String,
    checked: Schema.Boolean,
  },
  CompletedTrackerAction: { error: Schema.NullOr(Schema.String) },
  ChangedWritingMode: { mode: Schema.String },
  ChangedCustomInstructions: { value: Schema.String },
  ToggledReviewGuides: { enabled: Schema.Boolean },
  ChangedReviewGuideInstructions: { value: Schema.String },
  ToggledSeparateModel: {
    field: Schema.Literals(["writer", "reviewGuide"]),
    enabled: Schema.Boolean,
  },
  PickedModel: { field: Schema.Literals(["writer", "reviewGuide"]), value: Schema.String },
  ToggledFollowTemplates: { enabled: Schema.Boolean },
  ToggledAdvanced: {},
  ToggledAutoPull: { enabled: Schema.Boolean },
  ToggledRemoveAgentCredits: { enabled: Schema.Boolean },
  PickedMergeMethod: { value: Schema.String },
  CompletedSaveSettings: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
type Msg = typeof SourceControlSettingsMessage.Type;
type H = Html.H<Msg>;

const SourceControlSettingsModel = Schema.Struct({
  expanded: Schema.Array(Schema.String),
  tokenDrafts: Schema.Record(Schema.String, TokenDraft),
  signIns: Schema.Record(Schema.String, SignIn),
  revealed: Schema.Array(Schema.String),
  /** Credential drafts per tracker account key; `add:<tracker>` drafts a new account. */
  trackerDrafts: Schema.Record(Schema.String, Schema.String),
  addingTrackerAccount: Schema.NullOr(Schema.String),
  advancedOpen: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
type SourceControlSettingsModel = typeof SourceControlSettingsModel.Type;

const saveSettings = (patch: AgentsSourceControlPatch) =>
  SaveSourceControlSettings.make({ patch }).pipe(
    agentsResult((error) => SourceControlSettingsMessage.CompletedSaveSettings({ error })),
  );

const trackerKey = (tracker: Pick<IssueTrackerConnection, "tracker" | "accountId">) =>
  `${tracker.tracker}:${tracker.accountId ?? ""}`;

const allTrackers = (list: IssueTrackerConnectionList) => [
  ...list.trackers,
  ...(list.accounts ?? []),
];

const settingsOf = (
  result: AsyncResult.AsyncResult<
    AgentsSourceControlSettings,
    SettingsAgentsApi.SettingsAgentsError
  >,
) => (AsyncResult.isSuccess(result) ? result.value : null);

const modelValue = (value: AgentsModelChoice | null) =>
  value === null ? "" : `${value.instanceId}\u0000${value.model}`;

const parseModel = (value: string): AgentsModelChoice | null => {
  const [instanceId, model] = value.split("\u0000");
  // The picker's value is a plain "instanceId\0model" string.
  return instanceId && model ? { instanceId: ProviderInstanceId.make(instanceId), model } : null;
};

const statusDot = (item: AgentsSourceControlItem) => {
  if (!item.isProvider && !item.implemented) return "bg-muted-foreground/35";
  if (item.isProvider) {
    return item.status === "available" && item.authStatus === "authenticated"
      ? "bg-success"
      : "bg-muted-foreground/35";
  }
  return item.status === "available" ? "bg-success" : "bg-warning";
};

/** Resolved copy with inline code where apps/web wraps a `<Var>` in `<code>`. */
const InlineCode = (h: H, text: string) =>
  h.code.class("rounded bg-muted px-1 py-px text-2xs").children(text);

/** Splits `text` on each sentinel and puts `nodes[i]` where sentinel `i` stood. */
function withNodes<N>(text: string, nodes: ReadonlyArray<N>): ReadonlyArray<string | N> {
  const out: Array<string | N> = [];
  let rest = text;
  nodes.forEach((node, index) => {
    const marker = String.fromCharCode(1 + index);
    const at = rest.indexOf(marker);
    if (at < 0) return;
    out.push(rest.slice(0, at), node);
    rest = rest.slice(at + 1);
  });
  out.push(rest);
  return out;
}

const SENTINEL_1 = String.fromCharCode(1);
const SENTINEL_2 = String.fromCharCode(2);

/** apps/web's RedactedSensitiveText: the account blurred until clicked. */
const RedactedAccount = (h: H, m: M, kind: string, account: string, revealed: boolean) =>
  h.button
    .attr("type", "button")
    .attr("aria-label", m(msg("Toggle source control account visibility")))
    .attr("title", revealed ? m(msg("Click to hide account")) : m(msg("Click to reveal account")))
    .class(
      "min-w-0 cursor-pointer rounded-sm font-mono text-2xs leading-normal transition hover:text-foreground",
      revealed ? "text-muted-foreground" : "select-none text-muted-foreground blur-xs",
    )
    .on("click", SourceControlSettingsMessage.ToggledRevealAccounts({ kind: `summary:${kind}` }))
    .children(revealed ? account : redactedPlaceholder(account));

function itemSummary(h: H, item: AgentsSourceControlItem, m: M, revealed: boolean) {
  if (item.isProvider && item.status === "available" && item.authStatus === "authenticated") {
    const parts = item.account
      ? m(msg`Authenticated as ${{ account: "\u0000" }}`).split("\u0000")
      : [m(msg("Authenticated"))];
    return [
      h.span.children(
        parts[0] ?? "",
        item.account ? RedactedAccount(h, m, item.kind, item.account, revealed) : null,
        parts[1] ?? "",
      ),
      item.authDetail ? h.span.children(`· ${item.authDetail}`) : null,
    ];
  }
  if (
    item.isProvider &&
    item.status === "available" &&
    item.authStatus === "unauthenticated" &&
    item.executable &&
    !item.accounts?.some((entry) => entry.authenticated)
  ) {
    const parts = m(
      msg`${{ label: item.label }} is not authenticated on this server. Sign in or configure credentials using the ${{ executable: "\u0000" }} tool on the server host to enable change request features.`,
    ).split("\u0000");
    return [
      h.span.children(
        parts[0] ?? "",
        h.code.class("rounded bg-muted px-1 py-px text-2xs").children(item.executable),
        parts[1] ?? "",
      ),
      null,
    ];
  }
  return [h.span.children(itemSummaryText(item, m)), null];
}

function itemSummaryText(item: AgentsSourceControlItem, m: M): string {
  const installHint = sourceControlInstallHintText(item.installHint, m);
  if (!item.isProvider && !item.implemented) {
    return m(msg`Support for ${{ label: item.label }} is coming soon.`);
  }
  if (item.status !== "available") {
    return m(msg`Not available on this server: ${{ installHint }}`);
  }
  if (!item.isProvider) return m(msg("Available"));
  if (item.authStatus === "authenticated") {
    const who = item.account
      ? m(msg`Authenticated as ${{ account: item.account }}`)
      : m(msg("Authenticated"));
    return item.authDetail ? `${who} · ${item.authDetail}` : who;
  }
  if (item.authStatus === "unauthenticated") {
    if (!item.executable) return m(msg`Available. ${{ installHint }}`);
    if (item.accounts?.some((entry) => entry.authenticated)) {
      return item.authDetail ?? m(msg`Every ${{ label: item.label }} host is turned off.`);
    }
    return m(
      msg`${{ label: item.label }} is not authenticated on this server. Sign in or configure credentials using the ${{ executable: item.executable }} tool on the server host to enable change request features.`,
    );
  }
  return m(
    msg`Could not verify ${{ label: item.label }}. ${{ detail: item.authDetail ?? installHint }}`,
  );
}

/** apps/web's SourceControlItemMark: the host's icon with its status dot on the corner. */
const SourceControlMark = (h: H, item: AgentsSourceControlItem) => {
  const icon = SourceControlIconImage(h, item);
  return icon === null
    ? h.span.attr("aria-hidden", "true").class("size-2 shrink-0 rounded-full", statusDot(item))
    : h.span
        .class("relative inline-flex size-5 shrink-0 items-center justify-center")
        .children(
          icon,
          h.span
            .attr("aria-hidden", "true")
            .class(
              "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
              statusDot(item),
            ),
        );
};

/** apps/web's SourceControlSectionSkeleton rows, shaped like two `ItemRow`s. */
const ItemRowsSkeleton = (h: H, label: string | null) =>
  h.div
    .attr("role", label === null ? undefined : "status")
    .attr("aria-label", label ?? undefined)
    .attr("aria-hidden", label === null ? "true" : undefined)
    .class("divide-y divide-border/50")
    .children(
      ["primary", "secondary"].map((row) =>
        h.div
          .key(row)
          .attr("aria-hidden", "true")
          .class("px-3 py-3 sm:px-4")
          .children(
            h.div
              .class("flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between")
              .children(
                h.div
                  .class("min-w-0 flex-1 space-y-2")
                  .children(
                    h.div
                      .class("flex items-center gap-2")
                      .children(
                        h.span
                          .class("relative inline-flex size-5 shrink-0 items-center justify-center")
                          .children(
                            Skeleton(h).class("size-4.5"),
                            Skeleton(h, { shape: "pill" }).class(
                              "pointer-events-none absolute -left-0.5 -top-0.5 size-2",
                            ),
                          ),
                        Skeleton(h, { shape: "pill" }).class("h-4 w-28"),
                        Skeleton(h, { shape: "pill" }).class("h-5 w-14"),
                      ),
                    Skeleton(h, { shape: "pill" }).class("h-3 w-full max-w-xs"),
                  ),
                h.div
                  .class("flex shrink-0 items-center gap-2")
                  .children(
                    Skeleton(h).class("size-7"),
                    Skeleton(h, { shape: "pill" }).class("h-5 w-9"),
                  ),
              ),
          ),
      ),
    );

const ItemRow = (
  h: H,
  m: M,
  options: {
    readonly item: AgentsSourceControlItem;
    readonly offered: Readonly<Record<string, boolean>> | null;
    readonly expanded: boolean;
    readonly details: ReturnType<typeof HostDetails> | null;
    readonly revealed: boolean;
  },
) => {
  const { item, offered } = options;
  const comingSoon = !item.isProvider && !item.implemented;
  const key = `${item.isProvider ? "provider" : "vcs"}:${item.kind}`;
  return Collapsible.Root(h, {
    key,
    props: { open: options.expanded && options.details !== null },
    onEmit: Collapsible.events(h, {
      onToggle: () => SourceControlSettingsMessage.ToggledDetails({ key }),
    }),
    view: (fold) =>
      fold
        .root(h.div.class("transition-colors hover:bg-muted/20", comingSoon && "opacity-80"))
        .children(
          h.div
            .class(
              "flex flex-col gap-3 px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-4",
            )
            .children(
              h.div
                .class("min-w-0 flex-1 space-y-1")
                .children(
                  h.div
                    .class("flex min-w-0 flex-wrap items-center gap-2")
                    .children(
                      SourceControlMark(h, item),
                      h.span
                        .class("truncate text-sm font-medium text-foreground")
                        .children(item.label),
                      item.version
                        ? h.code.class("text-xs text-muted-foreground").children(item.version)
                        : null,
                      comingSoon
                        ? Badge(h, { variant: "warning", size: "sm" }).children(
                            m(msg("Coming Soon")),
                          )
                        : null,
                      item.isProvider && item.authStatus === "unauthenticated"
                        ? Badge(h, { variant: "secondary", size: "sm" }).children(
                            m(msg("Not authenticated")),
                          )
                        : null,
                    ),
                  h.p
                    .class(
                      "flex min-w-0 flex-wrap items-center gap-x-1 text-xs leading-normal text-muted-foreground/80 [overflow-wrap:anywhere]",
                    )
                    .children(itemSummary(h, item, m, options.revealed)),
                ),
              h.div
                .class("flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end")
                .children(
                  options.details === null
                    ? null
                    : Button(h, {
                        variant: "ghost-muted",
                        size: "icon-xs",
                        element: fold.trigger(h.button),
                      })
                        .attr("aria-label", m(msg`Toggle ${{ label: item.label }} details`))
                        .children(
                          h.span
                            .class(
                              "inline-flex transition-transform",
                              options.expanded && "rotate-180",
                            )
                            .children(Icons.chevronDown(h, 14)),
                        ),
                  offered !== null
                    ? Switch(h, {
                        checked: isOffered(offered, item.kind),
                        label: m(
                          msg`Offer ${{ label: item.label }} when adding or publishing a project`,
                        ),
                        onToggle: SourceControlSettingsMessage.ToggledOffered({
                          kind: item.kind,
                          offered: !isOffered(offered, item.kind),
                        }),
                      })
                    : comingSoon
                      ? null
                      : Switch(h, {
                          checked: item.status === "available",
                          disabled: true,
                          label: m(msg`${{ label: item.label }} availability`),
                        }),
                ),
            ),
          fold.panel(h.div.class("px-3 pb-4 pt-1 sm:px-4"))?.children(options.details) ?? null,
        ),
  });
};

const AppSignInCard = (
  h: H,
  m: M,
  item: AgentsSourceControlItem,
  settings: AgentsSourceControlSettings,
  signIn: SignIn | undefined,
  revealedApp: boolean,
) => {
  const definition = sourceControlDefinition(item.kind);
  const appSignIn = definition?.credentials?.appSignIn;
  if (!definition || !appSignIn) return null;
  const host = appSignIn.hosts[0] ?? "";
  const saved = settings.credentials[item.kind];
  const signedIn = (saved?.signIns[host] ?? "").length > 0;
  const tokenOverrides = hasToken(saved?.tokens[host]);
  const waiting = !signedIn && signIn?.status === "waiting" ? signIn.prompt : null;
  const failed = !signedIn && signIn?.status === "failed" ? signIn.message : null;
  const subtitle = signedIn
    ? tokenOverrides
      ? m(msg("Signed in, but the token saved below is used while it can be read."))
      : item.account
        ? h.span
            .class("flex min-w-0 items-center gap-1")
            .children(
              m(msg("Signed in as")),
              RedactedAccount(h, m, `app:${item.kind}`, item.account, revealedApp),
            )
        : m(msg("Signed in"))
    : waiting
      ? m(msg("Approve the app on GitHub to finish signing in."))
      : m(msg("A far higher GitHub API rate limit than a personal token or gh login."));
  const action = signedIn
    ? Button(h, {
        variant: "outline",
        size: "xs",
        onPress: SourceControlSettingsMessage.PressedSignOut({ kind: item.kind, host }),
      }).children(m(msg("Sign out")))
    : waiting
      ? Button(h, {
          variant: "ghost",
          size: "xs",
          onPress: SourceControlSettingsMessage.PressedCancelSignIn({ kind: item.kind }),
        }).children(m(msg("Cancel")))
      : Button(h, {
          size: "xs",
          disabled: signIn?.status === "starting",
          onPress: SourceControlSettingsMessage.PressedAppSignIn({ kind: item.kind, host }),
        }).children(failed ? m(msg("Try again")) : m(msg("Sign in with GitHub")));
  return h.div
    .attr("aria-label", appSignIn.appName)
    .class(
      "overflow-hidden rounded-xl border bg-card",
      failed ? "border-destructive/40" : "border-border",
    )
    .children(
      h.div
        .class("flex items-center gap-3 p-3")
        .children(
          h.div
            .class("relative size-10 shrink-0")
            .children(
              h.img.attr("src", appIconUrl).attr("alt", "").class("size-full"),
              signedIn
                ? h.span
                    .class(
                      "absolute -right-1 -bottom-1 grid size-4 place-items-center rounded-full bg-success text-white ring-2 ring-card",
                    )
                    .children(LucideIcon(h, Check, { size: 10, strokeWidth: 3 }))
                : null,
            ),
          h.div
            .class("min-w-0 flex-1 space-y-0.5")
            .children(
              h.p.class("text-sm font-medium text-foreground").children(appSignIn.appName),
              h.div.class("text-xs text-muted-foreground").children(subtitle),
            ),
          h.div.class("shrink-0").children(action),
        ),
      waiting
        ? h.div
            .class(
              "grid gap-3 border-t border-border bg-muted/40 px-3 py-4 sm:grid-cols-[auto_1fr] sm:items-center sm:gap-6",
            )
            .children(
              h.div.class("flex items-center gap-2").children(
                h.div
                  .class("flex items-center gap-1 font-mono text-lg font-medium")
                  .children(
                    h.span.class("sr-only").children(waiting.userCode),
                    ...Array.from(waiting.userCode, (char, index) =>
                      char === "-"
                        ? h.span
                            .key(String(index))
                            .attr("aria-hidden", "true")
                            .class("px-0.5 text-muted-foreground")
                            .children("–")
                        : h.span
                            .key(String(index))
                            .attr("aria-hidden", "true")
                            .class(
                              "grid h-10 w-8 place-items-center rounded-md border border-border bg-background shadow-xs",
                            )
                            .children(char),
                    ),
                  ),
                Button(h, {
                  variant: "ghost",
                  size: "icon-xs",
                  onPress: SourceControlSettingsMessage.PressedCopySignInCode({
                    code: waiting.userCode,
                  }),
                })
                  .attr("aria-label", m(msg("Copy code")))
                  .children(LucideIcon(h, Copy, { size: 14 })),
              ),
              h.div.class("grid gap-2 sm:justify-items-end").children(
                LinkButton(h, { href: waiting.verificationUri, size: "sm" })
                  .on(
                    "click",
                    SourceControlSettingsMessage.PressedCopySignInCode({ code: waiting.userCode }),
                  )
                  .children(
                    m(msg("Copy code & open GitHub")),
                    LucideIcon(h, ExternalLink, { size: 14 }),
                  ),
                h.p.class("flex items-center gap-1.5 text-xs text-muted-foreground").children(
                  h.span.attr("aria-hidden", "true").class("size-1.5 rounded-full bg-warning"),
                  m(
                    msg`Waiting for approval · code expires at ${{
                      time: new Date(waiting.expiresAt).toLocaleTimeString(undefined, {
                        hour: "numeric",
                        minute: "2-digit",
                      }),
                    }}`,
                  ),
                ),
              ),
            )
        : null,
      signedIn
        ? h.div
            .class(
              "flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground",
            )
            .children(
              h.span
                .class("min-w-0 flex-1")
                .children(
                  m(
                    msg(
                      "Reaches repositories in accounts and organizations that installed the app.",
                    ),
                  ),
                ),
              LinkButton(h, {
                href: appSignIn.installUrl,
                variant: "link",
                size: "micro",
              }).children(m(msg("Install on an organization"))),
              LinkButton(h, { href: appSignIn.revokeUrl, variant: "link", size: "micro" }).children(
                m(msg("Manage on GitHub")),
              ),
            )
        : null,
      failed
        ? h.p
            .attr("role", "alert")
            .class(
              "border-t border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive",
            )
            .children(failed)
        : null,
    );
};

const TokenForm = (
  h: H,
  m: M,
  item: AgentsSourceControlItem,
  settings: AgentsSourceControlSettings,
  model: SourceControlSettingsModel,
) => {
  const definition = sourceControlDefinition(item.kind);
  const credentials = definition?.credentials;
  if (!definition || !credentials) return null;
  const tokens = settings.credentials[item.kind]?.tokens ?? {};
  const draft = model.tokenDrafts[item.kind] ?? { host: definition.publicHost ?? "", token: "" };
  const host = draft.host.trim().toLowerCase();
  const saved = hasToken(tokens[host]);
  const savedHosts = Object.entries(tokens)
    .filter(([, value]) => hasToken(value))
    .map(([entry]) => entry);
  const linkHost = host || definition.publicHost || "";
  return h.div
    .attr("aria-label", m(msg`${{ host: definition.label }} token`))
    .class("grid gap-3")
    .children(
      h.p.class("max-w-2xl text-xs leading-relaxed text-muted-foreground").children(
        ...withNodes(
          m(
            msg`A token saved here is used before ${{ envVar: SENTINEL_1 }} and the ${{ cliName: SENTINEL_2 }} login, so ${{ host: definition.label }} works without the ${{ cliLabel: credentials.cliLabel }}. Give it ${{ access: credentials.tokenAccess }}.`,
          ),
          [InlineCode(h, credentials.tokenEnvVar), InlineCode(h, credentials.cliName)],
        ),
        " ",
        linkHost
          ? h.a
              .attr("href", credentials.newTokenUrl(linkHost))
              .attr("target", "_blank")
              .attr("rel", "noreferrer noopener")
              .class(inlineButtonClass())
              .children(m(msg("Create a token")), LucideIcon(h, ExternalLink, { size: 12 }))
          : null,
      ),
      h.div.class("grid gap-3 sm:grid-cols-[12rem_1fr]").children(
        h.label.class("grid gap-1.5 text-xs font-medium text-foreground").children(
          m(msg("Host")),
          Input(h, {
            size: "sm",
            value: draft.host,
            onUpdate: (value) =>
              SourceControlSettingsMessage.ChangedTokenHost({ kind: item.kind, host: value }),
          })
            .attr("placeholder", definition.publicHost ?? "")
            .attr("autocomplete", "off"),
        ),
        h.label.class("grid gap-1.5 text-xs font-medium text-foreground").children(
          m(msg("Token")),
          Input(h, {
            size: "sm",
            value: draft.token,
            onUpdate: (value) =>
              SourceControlSettingsMessage.ChangedToken({ kind: item.kind, token: value }),
          })
            .attr("type", "password")
            .attr("autocomplete", "off")
            .attr(
              "placeholder",
              saved ? m(msg("Stored secret, enter a new value to replace")) : m(msg("Not set")),
            ),
        ),
      ),
      h.div.class("flex items-center justify-between gap-3").children(
        h.p
          .class("text-xs text-muted-foreground")
          .children(
            savedHosts.length === 0
              ? m(
                  msg`No token saved; the server uses ${{ envVar: credentials.tokenEnvVar }} or the ${{ cliName: credentials.cliName }} login.`,
                )
              : m(msg`Saved for ${{ hosts: savedHosts.join(", ") }}.`),
          ),
        h.div.class("flex shrink-0 gap-2").children(
          saved
            ? Button(h, {
                variant: "outline",
                size: "xs",
                onPress: SourceControlSettingsMessage.PressedRemoveToken({ kind: item.kind }),
              }).children(m(msg("Remove")))
            : null,
          Button(h, {
            size: "xs",
            disabled: host.length === 0 || draft.token.trim().length === 0,
            onPress: SourceControlSettingsMessage.PressedSaveToken({ kind: item.kind }),
          }).children(m(msg({ context: "verb" })`Save`)),
        ),
      ),
    );
};

/** apps/web's RedactedLogin: blurred until the accounts are revealed. */
const RedactedLogin = (h: H, m: M, account: string, revealed: boolean) =>
  revealed
    ? h.span.class("min-w-0 truncate font-mono text-2xs").children(account)
    : h.span
        .class("min-w-0 truncate font-mono text-2xs")
        .children(
          h.span
            .attr("aria-hidden", "true")
            .class("select-none blur-xs")
            .children(redactedPlaceholder(account)),
          h.span.class("sr-only").children(m(msg("Hidden account"))),
        );

const AccountChoices = (
  h: H,
  m: M,
  item: AgentsSourceControlItem,
  settings: AgentsSourceControlSettings,
  revealed: boolean,
) => {
  const definition = sourceControlDefinition(item.kind);
  const credentials = definition?.credentials;
  if (!definition || !credentials || item.status !== "available") return null;
  const hosts = settings.credentials[item.kind]?.hosts ?? {};
  const groups = groupHostAccounts(item.accounts ?? []);
  const shown = (account: string) => (revealed ? account : "••••••");
  if (groups.length === 0) {
    return h.p
      .class("text-xs text-muted-foreground")
      .children(
        m(
          msg`Sign in with ${{ command: credentials.loginCommand }} on the server host, then rescan to choose accounts here.`,
        ),
      );
  }
  return h.div.class("grid gap-4").children(
    h.div.class("flex items-center justify-between gap-3").children(
      h.p
        .class("max-w-2xl text-xs leading-relaxed text-muted-foreground")
        .children(
          ...withNodes(
            m(
              msg`Choose which ${{ cliName: SENTINEL_1 }} login each ${{ host: definition.label }} host uses, or turn a host off.`,
            ),
            [InlineCode(h, credentials.cliName)],
          ),
        ),
      Button(h, {
        variant: "ghost-muted",
        size: "icon-xs",
        onPress: SourceControlSettingsMessage.ToggledRevealAccounts({ kind: item.kind }),
      })
        .attr("aria-pressed", revealed ? "true" : "false")
        .attr(
          "aria-label",
          revealed
            ? m(msg`Hide ${{ label: definition.label }} accounts`)
            : m(msg`Reveal ${{ label: definition.label }} accounts`),
        )
        .children(LucideIcon(h, revealed ? EyeOff : Eye, { size: 16 })),
    ),
    ...groups.map((group) => {
      const choice = hosts[group.host];
      const enabled = choice?.enabled ?? true;
      const stalePin = choice?.account !== undefined && !group.selectable.includes(choice.account);
      const pinned = choice?.account !== undefined && !stalePin ? choice.account : "";
      return h.div
        .key(group.host)
        .class("grid gap-2")
        .children(
          h.div.class("flex items-center justify-between gap-3").children(
            h.div
              .class("min-w-0 space-y-0.5")
              .children(
                h.span.class("text-xs font-medium text-foreground").children(group.host),
                group.selectable.length === 1
                  ? h.p
                      .class("flex min-w-0 items-center gap-1 text-xs text-muted-foreground")
                      .children(
                        h.span.children(m(msg("Signed in as"))),
                        RedactedLogin(h, m, group.selectable[0]!, revealed),
                      )
                  : null,
              ),
            Switch(h, {
              checked: enabled,
              label: m(msg`Use ${{ label: definition.label }} on ${{ host: group.host }}`),
              onCheckedChange: (checked) =>
                SourceControlSettingsMessage.ToggledHostEnabled({
                  kind: item.kind,
                  host: group.host,
                  enabled: checked,
                }),
            }),
          ),
          group.selectable.length > 1
            ? h.div.class("flex items-center justify-between gap-3").children(
                h.span.class("text-xs text-muted-foreground").children(m(msg("Account"))),
                SettingsSelect(h, {
                  key: `account:${item.kind}:${group.host}`,
                  width: "w-64 max-w-full",
                  label: m(msg`${{ label: definition.label }} account for ${{ host: group.host }}`),
                  disabled: !enabled,
                  value: pinned,
                  options: [
                    {
                      value: "",
                      label: group.activeAccount
                        ? m(
                            msg`Active ${{ cliName: credentials.cliName }} account (${{ account: shown(group.activeAccount) }})`,
                          )
                        : m(msg`Active ${{ cliName: credentials.cliName }} account`),
                    },
                    ...group.selectable.map((account, index) => ({
                      value: account,
                      label: revealed ? account : m(msg`Account ${{ number: index + 1 }}`),
                    })),
                  ],
                  onChange: (account) =>
                    SourceControlSettingsMessage.PickedHostAccount({
                      kind: item.kind,
                      host: group.host,
                      account,
                    }),
                }),
              )
            : null,
          stalePin
            ? h.div.class("flex items-center justify-between gap-3").children(
                h.p
                  .class("text-xs text-warning")
                  .children(
                    m(
                      msg`The chosen login is no longer signed in, so the active ${{ cliName: credentials.cliName }} login is used.`,
                    ),
                  ),
                Button(h, {
                  variant: "outline",
                  size: "xs",
                  onPress: SourceControlSettingsMessage.PickedHostAccount({
                    kind: item.kind,
                    host: group.host,
                    account: "",
                  }),
                }).children(m(msg("Use active login"))),
              )
            : null,
          ...group.broken.map((entry) =>
            h.p
              .key(entry.account)
              .class("text-xs text-muted-foreground/70")
              .children(
                entry.error
                  ? m(
                      msg`${{ account: shown(entry.account) }} can't be used: ${{ error: entry.error }}`,
                    )
                  : m(
                      msg`${{ account: shown(entry.account) }} can't be used: ${{ cliName: credentials.cliName }} reports this login as invalid.`,
                    ),
              ),
          ),
          group.environmentVariable
            ? h.p
                .class("text-xs text-warning")
                .children(
                  m(
                    msg`${{ variable: group.environmentVariable }} is set on the server, so it overrides the account chosen here until it is unset.`,
                  ),
                )
            : null,
        );
    }),
  );
};

const GenericHostSettings = (
  h: H,
  m: M,
  item: AgentsSourceControlItem,
  settings: AgentsSourceControlSettings,
) => {
  const definition = sourceControlDefinition(item.kind);
  const fields = hostSettingsFields(definition);
  if (fields.length === 0) return null;
  const saved = settings.hostSettings[item.kind] ?? {};
  const hasSaved = Object.values(saved).some((value) => value !== "" && value !== undefined);
  return h.div.class("grid gap-3").children(
    ...fields.map((field) => {
      const value = saved[field.key];
      const isSaved = hasToken(value);
      return h.label
        .key(field.key)
        .class("grid gap-1.5 text-xs")
        .children(
          h.span.class("font-medium text-foreground").children(field.label),
          field.description
            ? h.span.class("text-muted-foreground").children(field.description)
            : null,
          h.input
            .attr("type", field.secret ? "password" : "text")
            .attr("autocomplete", "off")
            .attr(
              "placeholder",
              field.secret && isSaved
                ? m(msg("Stored secret, enter a new value to replace"))
                : (field.placeholder ?? ""),
            )
            .attr("data-slot", "input")
            .class(
              "h-7 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-xs text-foreground outline-none placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24",
            )
            .value(field.secret || typeof value !== "string" ? "" : value)
            .on("change", ({ value: next }) =>
              SourceControlSettingsMessage.ChangedHostField({
                kind: item.kind,
                key: field.key,
                value: next,
              }),
            ),
        );
    }),
    hasSaved
      ? h.div.class("flex justify-end").children(
          Button(h, {
            variant: "outline",
            size: "xs",
            onPress: SourceControlSettingsMessage.PressedRemoveHostSettings({ kind: item.kind }),
          }).children(m(msg("Remove"))),
        )
      : null,
  );
};

const HostDetails = (
  h: H,
  m: M,
  item: AgentsSourceControlItem,
  settings: AgentsSourceControlSettings | null,
  model: SourceControlSettingsModel,
) => {
  const definition = sourceControlDefinition(item.kind);
  if (settings === null || !definition?.settings) return null;
  if (!definition.credentials) return GenericHostSettings(h, m, item, settings);
  const appSignIn = definition.credentials.appSignIn && item.appSignIn === true;
  return h.div
    .class("grid gap-6")
    .children(
      appSignIn
        ? AppSignInCard(
            h,
            m,
            item,
            settings,
            model.signIns[item.kind],
            model.revealed.includes(`summary:app:${item.kind}`),
          )
        : null,
      appSignIn
        ? h.div
            .class("flex items-center gap-3 text-[10px] text-muted-foreground")
            .children(
              h.span.attr("aria-hidden", "true").class("h-px flex-1 bg-border"),
              m(msg("Or use your own credentials")),
              h.span.attr("aria-hidden", "true").class("h-px flex-1 bg-border"),
            )
        : null,
      TokenForm(h, m, item, settings, model),
      AccountChoices(h, m, item, settings, model.revealed.includes(item.kind)),
    );
};

const TrackerRow = (
  h: H,
  m: M,
  options: {
    readonly tracker: IssueTrackerConnection;
    readonly list: IssueTrackerConnectionList;
    readonly projects: ReadonlyArray<ProjectItem>;
    readonly model: SourceControlSettingsModel;
    readonly canAddAccount: boolean;
  },
) => {
  const { tracker, list, model } = options;
  const key = trackerKey(tracker);
  const expanded = model.expanded.includes(`tracker:${key}`);
  const bindings = issueTrackerBindings(list);
  const usable = tracker.connected && tracker.account !== null;
  const draft = model.trackerDrafts[key] ?? "";
  const addKey = `add:${tracker.tracker}`;
  const addDraft = model.trackerDrafts[addKey] ?? "";
  return Collapsible.Root(h, {
    key,
    props: { open: expanded },
    onEmit: Collapsible.events(h, {
      onToggle: () => SourceControlSettingsMessage.ToggledDetails({ key: `tracker:${key}` }),
    }),
    view: (fold) =>
      fold.root(h.div.class("transition-colors hover:bg-muted/20")).children(
        h.div.class("flex items-center justify-between gap-3 px-3 py-3 sm:px-4").children(
          h.div
            .class("min-w-0 flex-1 space-y-1")
            .children(
              h.div
                .class("flex min-w-0 flex-wrap items-center gap-2")
                .children(
                  h.span
                    .class("relative inline-flex size-5 shrink-0 items-center justify-center")
                    .children(
                      IssueTrackerIconImage(h, tracker.tracker),
                      h.span
                        .attr("aria-hidden", "true")
                        .class(
                          "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
                          usable ? "bg-success" : "bg-muted-foreground/35",
                        ),
                    ),
                  h.span
                    .class("truncate text-sm font-medium text-foreground")
                    .children(tracker.displayName),
                  tracker.workspace
                    ? h.span
                        .class("truncate text-xs text-muted-foreground")
                        .children(tracker.workspace)
                    : null,
                  tracker.connected && tracker.account === null
                    ? Badge(h, { variant: "error", size: "sm" }).children(
                        m(msg("Credential rejected")),
                      )
                    : null,
                ),
              h.p
                .class("text-xs leading-normal text-muted-foreground/80")
                .children(issueTrackerSummary(tracker, bindings, m)),
            ),
          Button(h, {
            variant: "ghost-muted",
            size: "icon-xs",
            element: fold.trigger(h.button),
          })
            .attr("aria-label", m(msg`Toggle ${{ tracker: tracker.displayName }} details`))
            .children(
              h.span
                .class("inline-flex transition-transform", expanded && "rotate-180")
                .children(Icons.chevronDown(h, 14)),
            ),
        ),
        fold
          .panel(
            h.div
              .attr("aria-label", m(msg`${{ tracker: tracker.displayName }} settings`))
              .class("px-3 pb-4 pt-1 sm:px-4"),
          )
          ?.children(
            Settings.Row(h, {
              title: tracker.credential.label,
              description: [
                m(msg("Stored on the server.")),
                " ",
                tracker.credential.helpUrl
                  ? LinkButton(h, {
                      href: tracker.credential.helpUrl,
                      variant: "link",
                      size: "micro",
                    }).children(m(msg("Create one")), Icons.externalLink(h, 11))
                  : null,
              ],
              control: [
                Input(h, {
                  size: "sm",
                  value: draft,
                  onUpdate: (value) =>
                    SourceControlSettingsMessage.ChangedTrackerCredential({ key, value }),
                })
                  .attr("type", "password")
                  .attr("aria-label", tracker.credential.label)
                  .attr(
                    "placeholder",
                    tracker.connected
                      ? m(msg("Stored secret, enter a new value to replace"))
                      : m(msg("Not set")),
                  )
                  .class("sm:w-48"),
                Button(h, {
                  size: "xs",
                  disabled: draft.trim().length === 0,
                  onPress: SourceControlSettingsMessage.PressedConnectTracker({ key }),
                }).children(m(msg({ context: "verb" })`Save`)),
                tracker.connected
                  ? Button(h, {
                      variant: "ghost-destructive",
                      size: "icon-sm",
                      onPress: SourceControlSettingsMessage.PressedDisconnectTracker({ key }),
                    })
                      .attr("aria-label", m(msg`Disconnect ${{ tracker: tracker.displayName }}`))
                      .children(Icons.x(h, 13))
                  : null,
              ],
            }),
            usable && options.projects.length > 0 && hasIssueTrackerTeams(tracker, bindings)
              ? [
                  Settings.Row(h, {
                    title: m(msg("Projects")),
                    description: m(
                      msg`Pick one or more ${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }}s for each project. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.`,
                    ),
                  }),
                  ...options.projects.map((project) => {
                    const bound = boundIssueTrackerScopes(tracker, bindings[project.id]);
                    return h.div.key(project.id).children(
                      Settings.Row(h, {
                        title: project.title,
                        description: bound.length === 0 ? m(msg("Not bound")) : bound.join(", "),
                        control: h.div
                          .attr("role", "group")
                          .attr(
                            "aria-label",
                            m(
                              msg`${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }} for ${{ project: project.title }}`,
                            ),
                          )
                          .class("flex flex-wrap justify-end gap-3")
                          .children(
                            issueTrackerScopeOptions(tracker, bound).map((scope) =>
                              h.label
                                .key(scope.key)
                                .class("flex items-center gap-1.5 text-xs text-foreground")
                                .children(
                                  Checkbox(h, {
                                    key: `${project.id}:${scope.key}`,
                                    checked: bound.includes(scope.key),
                                    label: `${scope.name} (${scope.key})`,
                                    disabled: !scope.addable,
                                    onCheckedChange: (checked) =>
                                      SourceControlSettingsMessage.ToggledTrackerScope({
                                        key,
                                        projectId: project.id,
                                        scope: scope.key,
                                        checked,
                                      }),
                                  }),
                                  `${scope.name} (${scope.key})`,
                                ),
                            ),
                          ),
                      }),
                    );
                  }),
                ]
              : null,
            options.canAddAccount
              ? model.addingTrackerAccount === tracker.tracker
                ? Settings.Row(h, {
                    title: tracker.credential.label,
                    description: m(msg`For the new ${{ tracker: tracker.displayName }} account.`),
                    control: [
                      Input(h, {
                        size: "sm",
                        value: addDraft,
                        onUpdate: (value) =>
                          SourceControlSettingsMessage.ChangedTrackerCredential({
                            key: addKey,
                            value,
                          }),
                      })
                        .attr("type", "password")
                        .attr("aria-label", tracker.credential.label)
                        .class("sm:w-48"),
                      Button(h, {
                        size: "xs",
                        disabled: addDraft.trim().length === 0,
                        onPress: SourceControlSettingsMessage.PressedConnectTracker({
                          key: addKey,
                        }),
                      }).children(m(msg("Add"))),
                    ],
                  })
                : Settings.Row(h, {
                    title: m(msg("Another account")),
                    description: m(
                      msg`Connect a second ${{ tracker: tracker.displayName }} workspace or user.`,
                    ),
                    control: Button(h, {
                      variant: "outline",
                      size: "xs",
                      onPress: SourceControlSettingsMessage.PressedAddTrackerAccount({
                        key: tracker.tracker,
                      }),
                    }).children(Icons.plus(h, 12), m(msg("Add account"))),
                  })
              : null,
          ) ?? null,
      ),
  });
};

const ModelPicker = (
  h: H,
  m: M,
  settings: AgentsSourceControlSettings,
  field: "writer" | "reviewGuide",
  label: string,
) => {
  const value = field === "writer" ? settings.writerModel : settings.reviewGuideModel;
  const enabled = value !== null;
  return [
    enabled && settings.models.length > 0
      ? SettingsSelect(h, {
          key: `model:${field}`,
          width: "w-56",
          label,
          value: modelValue(value),
          options: [
            ...(settings.models.some((option) => modelValue(option) === modelValue(value))
              ? []
              : [{ value: modelValue(value), label: value?.model ?? "" }]),
            ...settings.models.map((option) => ({
              value: modelValue(option),
              label: `${option.instanceLabel} · ${option.modelName}`,
            })),
          ],
          onChange: (next) => SourceControlSettingsMessage.PickedModel({ field, value: next }),
        })
      : null,
    enabled && settings.models.length === 0
      ? h.span
          .class("text-sm text-muted-foreground")
          .children(m(msg("No text generation providers available.")))
      : null,
    Switch(h, {
      checked: enabled,
      disabled: !enabled && settings.models.length === 0,
      label:
        field === "writer"
          ? m(msg("Use a separate source control writer model"))
          : m(msg("Use a separate review guide model")),
      onCheckedChange: (checked) =>
        SourceControlSettingsMessage.ToggledSeparateModel({ field, enabled: checked }),
    }),
  ];
};

type Layers = (
  key: Exclude<(typeof SOURCE_CONTROL_INHERITANCE_KEYS)[number], "projectSettingsOverrides">,
  row?: string,
) => ReturnType<typeof InheritanceBadge<Msg, "defaultAutoPull">>;

const WritingSection = (
  h: H,
  m: M,
  settings: AgentsSourceControlSettings,
  model: SourceControlSettingsModel,
  layers: Layers,
) => {
  const mode =
    WRITING_MODES.find((entry) => entry.value === settings.writingMode) ?? WRITING_MODES[0]!;
  const styleDirty =
    settings.writingMode !== "repo_conventions" || settings.customInstructions !== "";
  return Settings.Section(h, {
    id: "source-control-text-generation",
    title: m(msg("Commits & pull requests")),
    children: [
      Settings.Row(h, {
        id: "source-control-writing-style",
        title: m(msg("Commit and pull request writing")),
        badge: layers("sourceControlWritingStyle"),
        description: m(mode.description),
        reset: styleDirty
          ? Settings.ResetButton(h, {
              label: m(msg("Reset commit and pull request writing to default")),
              onPress: SourceControlSettingsMessage.ChangedWritingMode({ mode: "reset" }),
            })
          : null,
        control: SettingsSelect(h, {
          key: "writing-mode",
          width: "w-full sm:w-56",
          label: m(msg("Commit and pull request writing")),
          value: settings.writingMode,
          options: WRITING_MODES.map((entry) => ({ value: entry.value, label: m(entry.label) })),
          onChange: (value) => SourceControlSettingsMessage.ChangedWritingMode({ mode: value }),
        }),
        ...(settings.writingMode === "custom"
          ? {
              children: [
                h.div.class("mt-3 max-w-2xl pb-3.5").children(
                  Textarea(h, { size: "sm" })
                    .attr("rows", "4")
                    .attr("aria-label", m(msg("Custom commit and pull request instructions")))
                    .attr(
                      "placeholder",
                      m(
                        msg(
                          "Keep commit subjects under 60 characters. Keep pull request descriptions short and plain.",
                        ),
                      ),
                    )
                    .value(settings.customInstructions)
                    .on("change", ({ value }) =>
                      SourceControlSettingsMessage.ChangedCustomInstructions({ value }),
                    ),
                ),
              ],
            }
          : {}),
      }),
      Settings.Row(h, {
        id: "review-guides",
        title: m(msg("Review guides (beta)")),
        badge: layers("reviewGuidesEnabled"),
        description: m(
          msg(
            "Add a Guide tab to pull requests. An agent explains the changes and points out decisions that need review.",
          ),
        ),
        control: Switch(h, {
          checked: settings.reviewGuidesEnabled,
          label: m(msg("Review guides")),
          onCheckedChange: (enabled) =>
            SourceControlSettingsMessage.ToggledReviewGuides({ enabled }),
        }),
      }),
      settings.reviewGuidesEnabled
        ? Settings.Row(h, {
            title: m(msg("Review guide model")),
            badge: layers("reviewGuideModelSelection"),
            description: m(
              msg(
                "Must be a coding agent: it reads the pull request over many steps. Off uses the writer model, or Codex or Claude if that model is a text generator.",
              ),
            ),
            control: ModelPicker(h, m, settings, "reviewGuide", m(msg("Review guide model"))),
          })
        : null,
      settings.reviewGuidesEnabled
        ? Settings.Row(h, {
            title: m(msg("Review guide instructions")),
            badge: layers("reviewGuideInstructions"),
            description: m(
              msg(
                "Your preferences for review guides: what to show first, dwell on, or skip. The guide's format and coverage stay the same.",
              ),
            ),
            reset:
              settings.reviewGuideInstructions !== ""
                ? Settings.ResetButton(h, {
                    label: m(msg("Reset review guide instructions to default")),
                    onPress: SourceControlSettingsMessage.ChangedReviewGuideInstructions({
                      value: "",
                    }),
                  })
                : null,
            children: [
              h.div.class("mt-3 max-w-2xl pb-3.5").children(
                Textarea(h, { size: "sm" })
                  .attr("rows", "3")
                  .attr("aria-label", m(msg("Review guide instructions")))
                  .value(settings.reviewGuideInstructions)
                  .on("change", ({ value }) =>
                    SourceControlSettingsMessage.ChangedReviewGuideInstructions({ value }),
                  ),
              ),
            ],
          })
        : null,
      Settings.AdvancedFold(h, {
        open: model.advancedOpen,
        onToggle: SourceControlSettingsMessage.ToggledAdvanced(),
        label: m(msg("Advanced")),
        children: [
          Settings.Row(h, {
            title: m(msg("Follow pull request templates")),
            badge: layers("sourceControlWritingStyle", "-templates"),
            description: m(msg("Use the repository's pull request template when it has one.")),
            reset: !settings.followChangeRequestTemplates
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset pull request templates to default")),
                  onPress: SourceControlSettingsMessage.ToggledFollowTemplates({ enabled: true }),
                })
              : null,
            control: Switch(h, {
              checked: settings.followChangeRequestTemplates,
              label: m(msg("Follow pull request templates")),
              onCheckedChange: (enabled) =>
                SourceControlSettingsMessage.ToggledFollowTemplates({ enabled }),
            }),
          }),
          Settings.Row(h, {
            title: m(msg("Source control writer model")),
            badge: layers("sourceControlWriterModelSelection"),
            description: m(
              msg(
                "Model for commit messages, pull request text, and branch or bookmark names. When disabled, use the text generation model configured for this environment.",
              ),
            ),
            control: ModelPicker(h, m, settings, "writer", m(msg("Source control writer model"))),
          }),
        ],
      }),
    ],
  });
};

const RepositoriesSection = (h: H, m: M, settings: AgentsSourceControlSettings, layers: Layers) =>
  Settings.Section(h, {
    title: m(msg("Repositories")),
    id: "source-control-defaults",
    children: [
      Settings.Row(h, {
        id: "automatic-pull",
        title: m(msg("Automatically pull")),
        badge: layers("defaultAutoPull"),
        description: m(
          msg(
            "Keeps the default branch current when the checkout has no local changes or commits. Projects can override it.",
          ),
        ),
        reset: settings.defaultAutoPull
          ? Settings.ResetButton(h, {
              label: m(msg("Reset default automatic pull to default")),
              onPress: SourceControlSettingsMessage.ToggledAutoPull({ enabled: false }),
            })
          : null,
        control: Switch(h, {
          checked: settings.defaultAutoPull,
          label: m(msg("Default automatic pull")),
          onCheckedChange: (enabled) => SourceControlSettingsMessage.ToggledAutoPull({ enabled }),
        }),
      }),
      Settings.Row(h, {
        id: "remove-agent-credits-on-merge",
        title: m(msg("Remove agent credits when merging")),
        badge: layers("removeAgentCreditsOnMerge"),
        description: m(
          msg(
            "Remove recognized agent credit lines from merge and squash messages on hosts that support it, keeping human co-authors. Includes auto-merge. Excludes merge queues, stack merges, and existing commits.",
          ),
        ),
        reset: settings.removeAgentCreditsOnMerge
          ? Settings.ResetButton(h, {
              label: m(msg("Reset agent credit removal to default")),
              onPress: SourceControlSettingsMessage.ToggledRemoveAgentCredits({ enabled: false }),
            })
          : null,
        control: Switch(h, {
          checked: settings.removeAgentCreditsOnMerge,
          label: m(msg("Remove agent credits when merging")),
          onCheckedChange: (enabled) =>
            SourceControlSettingsMessage.ToggledRemoveAgentCredits({ enabled }),
        }),
      }),
      Settings.Row(h, {
        id: "pull-request-merge-method",
        title: m(msg("Default merge method")),
        badge: layers("pullRequestMergeMethod"),
        description: m(
          msg(
            "Pull requests start with this method. Last selected reuses whatever you chose most recently on this device.",
          ),
        ),
        reset:
          settings.pullRequestMergeMethod !== null
            ? Settings.ResetButton(h, {
                label: m(msg("Reset default merge method to default")),
                onPress: SourceControlSettingsMessage.PickedMergeMethod({ value: "last" }),
              })
            : null,
        control: SettingsSelect(h, {
          key: "merge-method",
          label: m(msg("Default pull request merge method")),
          value: MERGE_METHODS.some(
            (method) => method.value === (settings.pullRequestMergeMethod ?? "last"),
          )
            ? (settings.pullRequestMergeMethod ?? "last")
            : null,
          placeholder: m(msg({ context: "values differ across targets" })`Mixed`),
          options: MERGE_METHODS.map((method) => ({ value: method.value, label: m(method.label) })),
          onChange: (value) => SourceControlSettingsMessage.PickedMergeMethod({ value }),
        }),
      }),
    ],
  });

const IssueTrackersSection = (
  h: H,
  m: M,
  result: AsyncResult.AsyncResult<
    IssueTrackerConnectionList,
    SettingsAgentsApi.SettingsAgentsError
  >,
  settings: AgentsSourceControlSettings | null,
  projects: ReadonlyArray<ProjectItem>,
  model: SourceControlSettingsModel,
) =>
  AsyncResult.match(result, {
    onInitial: () =>
      Settings.Section(h, {
        id: "issue-trackers",
        title: m(msg("Issue trackers")),
        children: [
          h.div
            .attr("role", "status")
            .attr("aria-label", m(msg("Loading issue trackers…")))
            .class("grid gap-3 px-4 py-3")
            .children(Skeleton(h).class("h-4 w-40"), Skeleton(h).class("h-8 w-full")),
        ],
      }),
    onFailure: () =>
      Settings.Section(h, {
        id: "issue-trackers",
        title: m(msg("Issue trackers")),
        children: [Settings.Note(h).children(m(msg("Could not load issue trackers")))],
      }),
    onSuccess: ({ value: list }) =>
      list.trackers.length === 0
        ? null
        : Settings.Section(h, {
            id: "issue-trackers",
            title: m(msg("Issue trackers")),
            children: list.trackers.flatMap((tracker) => {
              const added = (list.accounts ?? []).filter(
                (account) => account.tracker === tracker.tracker,
              );
              const canAddAccount =
                settings?.issueTrackerAccounts === true && (tracker.connected || added.length > 0);
              return [tracker, ...added].map((account) =>
                TrackerRow(h, m, {
                  tracker: account,
                  list,
                  projects,
                  model,
                  canAddAccount: canAddAccount && account.accountId === undefined,
                }),
              );
            }),
          }),
  });

const hostsPatch = (
  kind: string,
  fields: Readonly<Record<string, unknown>>,
): AgentsSourceControlPatch => ({
  sourceControlHosts: { [kind]: fields },
});

export const SourceControlSettings = Html.component({
  name: "SourceControlSettings",
  props: SettingsSectionProps,
  model: SourceControlSettingsModel,
  message: SourceControlSettingsMessage,
  reads: { i18n: I18n },
  queries: {
    discovery: {
      query: GetAgentsSourceControl,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    environment: {
      query: GetAgentsEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    settings: {
      query: GetSourceControlSettings,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    trackers: {
      query: GetIssueTrackers,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
  restore: (model) => ({ ...model, signIns: {}, tokenDrafts: {}, trackerDrafts: {} }),
})
  .make({
    init: () => ({
      expanded: [],
      tokenDrafts: {},
      signIns: {},
      revealed: [],
      trackerDrafts: {},
      addingTrackerAccount: null,
      advancedOpen: false,
      error: null,
    }),
    update: {
      PressedRescan: ($) => $.run(RescanSourceControl.make({})),
      ToggledOffered: ($, { kind, offered }) =>
        $.run(
          SaveAgentsSettings.make({
            patch: { offeredSourceControlProviders: { [kind]: offered } },
          }).pipe(
            agentsResult((error) => SourceControlSettingsMessage.CompletedSaveSettings({ error })),
          ),
        ),
      ToggledDetails: ($, { key }) =>
        $.evolve({
          expanded: (expanded) =>
            expanded.includes(key) ? expanded.filter((entry) => entry !== key) : [...expanded, key],
        }),
      ChangedTokenHost: ($, { kind, host }) =>
        $.evolve({
          tokenDrafts: (drafts) => ({
            ...drafts,
            [kind]: { host, token: drafts[kind]?.token ?? "" },
          }),
        }),
      ChangedToken: ($, { kind, token }) => {
        const host =
          $.model.tokenDrafts[kind]?.host ?? sourceControlDefinition(kind)?.publicHost ?? "";
        return $.evolve({ tokenDrafts: (drafts) => ({ ...drafts, [kind]: { host, token } }) });
      },
      PressedSaveToken: ($, { kind }) => {
        const settings = settingsOf($.queries.settings);
        const draft = $.model.tokenDrafts[kind];
        const host = draft?.host.trim().toLowerCase() ?? "";
        if (settings === null || !draft || host === "" || draft.token.trim() === "") return $.model;
        const tokens = settings.credentials[kind]?.tokens ?? {};
        return $.evolve({
          tokenDrafts: (drafts) => ({ ...drafts, [kind]: { host: draft.host, token: "" } }),
        }).run(
          // The whole map goes back; other hosts' redaction markers keep their tokens.
          saveSettings(hostsPatch(kind, { tokens: { ...tokens, [host]: draft.token.trim() } })),
        );
      },
      PressedRemoveToken: ($, { kind }) => {
        const settings = settingsOf($.queries.settings);
        if (settings === null) return $.model;
        const host = (
          $.model.tokenDrafts[kind]?.host ??
          sourceControlDefinition(kind)?.publicHost ??
          ""
        )
          .trim()
          .toLowerCase();
        const tokens = settings.credentials[kind]?.tokens ?? {};
        return $.run(saveSettings(hostsPatch(kind, { tokens: { ...tokens, [host]: "" } })));
      },
      ToggledHostEnabled: ($, { kind, host, enabled }) => {
        const settings = settingsOf($.queries.settings);
        if (settings === null) return $.model;
        const hosts = settings.credentials[kind]?.hosts ?? {};
        return $.run(
          saveSettings(
            hostsPatch(kind, { hosts: nextHostAccountChoices(hosts, host, { enabled }) }),
          ),
        );
      },
      PickedHostAccount: ($, { kind, host, account }) => {
        const settings = settingsOf($.queries.settings);
        if (settings === null) return $.model;
        const hosts = settings.credentials[kind]?.hosts ?? {};
        return $.run(
          saveSettings(
            hostsPatch(kind, {
              hosts: nextHostAccountChoices(hosts, host, {
                account: account === "" ? null : account,
              }),
            }),
          ),
        );
      },
      ToggledRevealAccounts: ($, { kind }) =>
        $.evolve({
          revealed: (revealed) =>
            revealed.includes(kind)
              ? revealed.filter((entry) => entry !== kind)
              : [...revealed, kind],
        }),
      ChangedHostField: ($, { kind, key, value }) => {
        const saved = settingsOf($.queries.settings)?.hostSettings[kind] ?? {};
        const next = value.trim();
        const field = hostSettingsFields(sourceControlDefinition(kind)).find(
          (entry) => entry.key === key,
        );
        // A blank secret field keeps the saved secret; clearing it goes through Remove.
        if (field?.secret && next === "") return $.model;
        if (!field?.secret && saved[key] === next) return $.model;
        return $.run(saveSettings(hostsPatch(kind, { [key]: next })));
      },
      PressedRemoveHostSettings: ($, { kind }) => {
        const saved = settingsOf($.queries.settings)?.hostSettings[kind] ?? {};
        return $.run(
          saveSettings(
            hostsPatch(kind, Object.fromEntries(Object.keys(saved).map((key) => [key, ""]))),
          ),
        );
      },
      PressedAppSignIn: ($, { kind, host }) =>
        $.evolve({
          signIns: (signIns) => ({
            ...signIns,
            [kind]: { status: "starting", host, prompt: null, message: null },
          }),
        }).run(
          StartSourceControlSignIn.make({ provider: kind, host }).pipe(
            Command.match({
              onSuccess: (prompt) =>
                SourceControlSettingsMessage.CompletedStartSignIn({ kind, prompt, error: null }),
              onFailure: (error) =>
                SourceControlSettingsMessage.CompletedStartSignIn({
                  kind,
                  prompt: null,
                  error: SettingsAgentsApi.settingsAgentsErrorText(error),
                }),
            }),
          ),
        ),
      CompletedStartSignIn: ($, { kind, prompt, error }) => {
        const current = $.model.signIns[kind];
        if (current?.status !== "starting") return $.model;
        if (prompt === null) {
          return $.evolve({
            signIns: (signIns) => ({
              ...signIns,
              [kind]: { ...current, status: "failed", message: error },
            }),
          });
        }
        return $.evolve({
          signIns: (signIns) => ({ ...signIns, [kind]: { ...current, status: "waiting", prompt } }),
        }).run(
          WaitSourceControlSignIn.make({ provider: kind, host: current.host }).pipe(
            agentsResult((waitError) =>
              SourceControlSettingsMessage.CompletedWaitSignIn({ kind, error: waitError }),
            ),
          ),
        );
      },
      CompletedWaitSignIn: ($, { kind, error }) => {
        const current = $.model.signIns[kind];
        // A cancel or sign-out owns the state by now.
        if (current?.status !== "waiting") return $.model;
        return $.evolve({
          signIns: (signIns) => ({
            ...signIns,
            [kind]:
              error === null
                ? { ...current, status: "idle", prompt: null }
                : { ...current, status: "failed", prompt: null, message: error },
          }),
        });
      },
      PressedCancelSignIn: ($, { kind }) => {
        const current = $.model.signIns[kind];
        if (!current) return $.model;
        return $.evolve({
          signIns: (signIns) => ({
            ...signIns,
            [kind]: { ...current, status: "idle", prompt: null },
          }),
        }).run(CancelSourceControlSignIn.make({ provider: kind, host: current.host }));
      },
      PressedSignOut: ($, { kind, host }) => {
        const settings = settingsOf($.queries.settings);
        if (settings === null) return $.model;
        const signIns = settings.credentials[kind]?.signIns ?? {};
        return $.evolve({
          signIns: (current) => {
            const { [kind]: _dropped, ...rest } = current;
            return rest;
          },
        }).run(saveSettings(hostsPatch(kind, { signIns: { ...signIns, [host]: "" } })));
      },
      PressedCopySignInCode: ($, { code }) => $.run(CopySourceControlText.make({ text: code })),
      ChangedTrackerCredential: ($, { key, value }) =>
        $.evolve({ trackerDrafts: (drafts) => ({ ...drafts, [key]: value }) }),
      PressedConnectTracker: ($, { key }) => {
        if (!AsyncResult.isSuccess($.queries.trackers)) return $.model;
        const token = ($.model.trackerDrafts[key] ?? "").trim();
        if (token === "") return $.model;
        const adding = key.startsWith("add:");
        const tracker = adding
          ? $.queries.trackers.value.trackers.find((entry) => `add:${entry.tracker}` === key)
          : allTrackers($.queries.trackers.value).find((entry) => trackerKey(entry) === key);
        if (!tracker) return $.model;
        return $.evolve({
          trackerDrafts: (drafts) => ({ ...drafts, [key]: "" }),
          addingTrackerAccount: (current) => (adding ? null : current),
        }).run(
          ConnectIssueTracker.make({
            input: adding
              ? { tracker: tracker.tracker, token, addAccount: true }
              : { tracker: tracker.tracker, accountId: tracker.accountId, token },
          }).pipe(
            agentsResult((error) => SourceControlSettingsMessage.CompletedTrackerAction({ error })),
          ),
        );
      },
      PressedDisconnectTracker: ($, { key }) => {
        if (!AsyncResult.isSuccess($.queries.trackers)) return $.model;
        const tracker = allTrackers($.queries.trackers.value).find(
          (entry) => trackerKey(entry) === key,
        );
        if (!tracker) return $.model;
        return $.run(
          ConnectIssueTracker.make({
            input: { tracker: tracker.tracker, accountId: tracker.accountId, token: null },
          }).pipe(
            agentsResult((error) => SourceControlSettingsMessage.CompletedTrackerAction({ error })),
          ),
        );
      },
      PressedAddTrackerAccount: ($, { key }) => $.evolve({ addingTrackerAccount: key }),
      ToggledTrackerScope: ($, { key, projectId, scope, checked }) => {
        if (!AsyncResult.isSuccess($.queries.trackers)) return $.model;
        const list = $.queries.trackers.value;
        const tracker = allTrackers(list).find((entry) => trackerKey(entry) === key);
        if (!tracker) return $.model;
        const current = boundIssueTrackerScopes(tracker, issueTrackerBindings(list)[projectId]);
        const next = checked
          ? [...current.filter((entry) => entry !== scope), scope]
          : current.filter((entry) => entry !== scope);
        const binding = issueTrackerBindingFor(tracker, current, next);
        return $.run(
          BindIssueTrackerProject.make({
            input: issueTrackerBindInput(projectId, tracker, binding),
          }).pipe(
            agentsResult((error) => SourceControlSettingsMessage.CompletedTrackerAction({ error })),
          ),
        );
      },
      CompletedTrackerAction: ($, { error }) => $.evolve({ error }),
      ChangedWritingMode: ($, { mode }) => {
        if (mode === "reset") {
          return $.run(
            saveSettings({ writingStyle: { mode: "repo_conventions", customInstructions: "" } }),
          );
        }
        const picked = WRITING_MODES.find((entry) => entry.value === mode);
        return picked ? $.run(saveSettings({ writingStyle: { mode: picked.value } })) : $.model;
      },
      ChangedCustomInstructions: ($, { value }) =>
        $.run(saveSettings({ writingStyle: { customInstructions: value.trim() } })),
      ToggledReviewGuides: ($, { enabled }) =>
        $.run(saveSettings({ reviewGuidesEnabled: enabled })),
      ChangedReviewGuideInstructions: ($, { value }) =>
        $.run(saveSettings({ reviewGuideInstructions: value.trim() })),
      ToggledSeparateModel: ($, { field, enabled }) => {
        const settings = settingsOf($.queries.settings);
        if (settings === null) return $.model;
        const fallback = settings.textGenerationModel ?? settings.models[0] ?? null;
        const value =
          enabled && fallback ? { instanceId: fallback.instanceId, model: fallback.model } : null;
        return $.run(
          saveSettings(field === "writer" ? { writerModel: value } : { reviewGuideModel: value }),
        );
      },
      PickedModel: ($, { field, value }) => {
        const picked = parseModel(value);
        if (picked === null) return $.model;
        return $.run(
          saveSettings(field === "writer" ? { writerModel: picked } : { reviewGuideModel: picked }),
        );
      },
      ToggledFollowTemplates: ($, { enabled }) =>
        $.run(saveSettings({ writingStyle: { followChangeRequestTemplates: enabled } })),
      ToggledAdvanced: ($) => $.evolve({ advancedOpen: (open) => !open }),
      ToggledAutoPull: ($, { enabled }) => $.run(saveSettings({ defaultAutoPull: enabled })),
      ToggledRemoveAgentCredits: ($, { enabled }) =>
        $.run(saveSettings({ removeAgentCreditsOnMerge: enabled })),
      PickedMergeMethod: ($, { value }) => {
        const method =
          value === "merge" || value === "squash" || value === "rebase" || value === "fast-forward"
            ? value
            : null;
        return $.run(saveSettings({ pullRequestMergeMethod: method }));
      },
      CompletedSaveSettings: ($, { error }) => $.evolve({ error }),
      DismissedError: ($) => $.evolve({ error: null }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const discovery = h.queries.discovery;
      const settings = settingsOf(h.queries.settings);
      const layers: Layers = (key, row) =>
        InheritanceBadge(h, m, h.props, settings?.inheritance, key, row);
      const offered = AsyncResult.isSuccess(h.queries.environment)
        ? h.queries.environment.value.offeredSourceControlProviders
        : {};
      const scanButton = Tooltip.Trigger(h, {
        key: "rescan",
        label: m(msg("Rescan Git and hosting integrations")),
        render: (trigger) =>
          Button(h, {
            element: trigger(h.button),
            variant: "ghost-muted",
            disabled: discovery.waiting,
            onPress: SourceControlSettingsMessage.PressedRescan(),
            size: "icon-xs",
          })
            .attr("aria-label", m(msg("Rescan server environment")))
            .children(Icons.refreshCw(h, 12)),
      });
      const emptyState = (title: string, description: string | null) =>
        Settings.Section(h, {
          title: m(msg("Server environment")),
          children: [
            h.div.class("space-y-3 px-3 py-6 text-center sm:px-4").children(
              h.p.class("text-sm font-medium text-foreground").children(title),
              description ? h.p.class("text-xs text-muted-foreground").children(description) : null,
              Button(h, {
                onPress: SourceControlSettingsMessage.PressedRescan(),
                variant: "outline",
                size: "sm",
              }).children(Icons.refreshCw(h, 12), m(msg("Scan"))),
            ),
          ],
        });
      return Settings.Page(h).children(
        settings === null ? null : RepositoriesSection(h, m, settings, layers),
        AsyncResult.match(discovery, {
          onInitial: () => [
            Settings.Section(h, {
              title: m(msg("Version Control")),
              headerAction: scanButton,
              children: [ItemRowsSkeleton(h, m(msg("Scanning the server environment…")))],
            }),
            Settings.Section(h, {
              title: m(msg("Source control providers")),
              children: [ItemRowsSkeleton(h, null)],
            }),
          ],
          onFailure: () => emptyState(m(msg("Could not scan the server environment")), null),
          onSuccess: ({ value: result }) =>
            result.versionControlSystems.length === 0 && result.sourceControlProviders.length === 0
              ? emptyState(
                  m(msg("Nothing detected yet")),
                  m(
                    msg(
                      "Install Git on the server, add optional hosting integrations or credentials your workspace needs, then rescan.",
                    ),
                  ),
                )
              : [
                  result.versionControlSystems.length > 0
                    ? Settings.Section(h, {
                        title: m(msg("Version Control")),
                        headerAction: scanButton,
                        children: result.versionControlSystems.map((item) =>
                          ItemRow(h, m, {
                            item,
                            offered: null,
                            expanded: false,
                            details: null,
                            revealed: false,
                          }),
                        ),
                      })
                    : null,
                  result.sourceControlProviders.length > 0
                    ? Settings.Section(h, {
                        title: m(msg("Source control providers")),
                        headerAction:
                          result.versionControlSystems.length > 0 ? undefined : scanButton,
                        children: result.sourceControlProviders.map((item) =>
                          ItemRow(h, m, {
                            item,
                            offered,
                            expanded: model.expanded.includes(`provider:${item.kind}`),
                            details: HostDetails(h, m, item, settings, model),
                            revealed: model.revealed.includes(`summary:${item.kind}`),
                          }),
                        ),
                      })
                    : null,
                ],
        }),
        IssueTrackersSection(h, m, h.queries.trackers, settings, h.props.projects, model),
        settings === null ? null : WritingSection(h, m, settings, model, layers),
        model.error === null
          ? null
          : AgentsBanner(h, {
              tone: "error",
              text: model.error,
              onDismiss: SourceControlSettingsMessage.DismissedError(),
            }),
      );
    },
  })
  .pipe(
    Component.provide([
      GetAgentsSourceControl.layer,
      GetAgentsEnvironment.layer,
      GetSourceControlSettings.layer,
      GetIssueTrackers.layer,
      SaveAgentsSettings.layer,
      SaveSourceControlSettings.layer,
      StartSourceControlSignIn.layer,
      WaitSourceControlSignIn.layer,
      CancelSourceControlSignIn.layer,
      CopySourceControlText.layer,
      ConnectIssueTracker.layer,
      BindIssueTrackerProject.layer,
      RescanSourceControl.layer,
    ]),
  );
