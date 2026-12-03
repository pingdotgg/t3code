import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  boundIssueTrackerScopes,
  hasIssueTrackerTeams,
  issueTrackerBindInput,
  issueTrackerBindingFor,
  issueTrackerBindings,
  issueTrackerConnectFailure,
  issueTrackerScopeOptions,
  issueTrackerSummary,
} from "@t3tools/client-runtime/state/issue-trackers";
import {
  ClientServerSettingsPatch,
  IssueTrackerBindProjectInput,
  IssueTrackerConnectInput,
  ProjectId,
  ProviderInstanceId,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
} from "@t3tools/contracts";
import { sourceControlInstallHintText } from "@t3tools/client-runtime/contract-labels";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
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
  Collapsible,
  Empty,
  Input,
  LinkButton,
  inlineButtonClass,
  LucideIcon,
  Menu,
  Settings,
  Skeleton,
  Spinner,
  Switch,
  Textarea,
  Tooltip,
} from "../../ui/index.ts";
import { Check, Copy, ExternalLink, Eye, EyeOff, GitPullRequestArrow } from "lucide";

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
import { EnvironmentRow, projectScopeMembers } from "./DataProjectScope.ts";
import {
  clearProjectOverridesPatch,
  hasProjectOverride,
  type ProjectOverrideRow,
  projectSourceControlPatch,
  scopedSourceControl,
} from "./SourceControlProjectScope.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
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

/** A project-scoped write: the picked project's overrides, as apps/web stores them. */
class SaveProjectSourceControl extends Command.Service<SaveProjectSourceControl>()(
  "settings/SourceControlSettings/SaveProjectSourceControl",
  {
    args: { patch: ClientServerSettingsPatch },
    /** The failure's text, or null once saved. */
    success: Schema.NullOr(Schema.String),
    mode: "queue",
    invalidates: () => [AgentsSourceControlSettingsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ patch }) =>
        core.updateServerSettings(patch).pipe(
          Effect.match({
            onSuccess: () => null,
            onFailure: (error) => SettingsCoreApi.coreErrorText(error),
          }),
        );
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

class RefetchIssueTrackers extends Command.Service<RefetchIssueTrackers>()(
  "settings/SourceControlSettings/RefetchIssueTrackers",
  { args: {}, success: Component.Noop, invalidates: () => [AgentsIssueTrackersTag] },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(Component.noop)));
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
  CompletedSaveToken: { kind: Schema.String, error: Schema.NullOr(Schema.String) },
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
  ChangedTrackerField: { key: Schema.String, field: Schema.String, value: Schema.String },
  CommittedTrackerCredential: { key: Schema.String, token: Schema.String },
  PressedDisconnectTracker: { key: Schema.String },
  PressedAddTrackerAccount: { key: Schema.String },
  ToggledTrackerScope: {
    key: Schema.String,
    projectId: ProjectId,
    scope: Schema.String,
    checked: Schema.Boolean,
  },
  CompletedTrackerAction: { error: Schema.NullOr(Schema.String) },
  CompletedConnectTracker: { key: Schema.String, error: Schema.NullOr(Schema.String) },
  OpenedTrackerScopes: { menu: Schema.String },
  ClosedTrackerScopes: {},
  PressedRetryTrackers: {},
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
  PressedClearProjectOverride: {
    row: Schema.Literals([
      "defaultAutoPull",
      "removeAgentCreditsOnMerge",
      "pullRequestMergeMethod",
      "sourceControlWritingStyle",
      "reviewGuideInstructions",
    ]),
  },
  DismissedError: {},
});
type Msg = typeof SourceControlSettingsMessage.Type;
type H = Html.H<Msg>;

const SourceControlSettingsModel = Schema.Struct({
  expanded: Schema.Array(Schema.String),
  tokenDrafts: Schema.Record(Schema.String, TokenDraft),
  /** Hosting kinds whose token write is in flight. */
  tokenSaving: Schema.Array(Schema.String),
  signIns: Schema.Record(Schema.String, SignIn),
  revealed: Schema.Array(Schema.String),
  /** Credential drafts per tracker account key; `add:<tracker>` drafts a new account. */
  trackerDrafts: Schema.Record(Schema.String, Schema.String),
  /** Drafts of a tracker's extra credential fields (a Jira site and email), per account key. */
  trackerFields: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  /** Account keys with a connect or binding write in flight. */
  trackerBusy: Schema.Array(Schema.String),
  /** The form a connect failed in (an account key or `add:<tracker>`), and why. */
  trackerFailure: Schema.NullOr(Schema.Struct({ key: Schema.String, text: Schema.String })),
  trackerMenu: Schema.NullOr(Schema.String),
  addingTrackerAccount: Schema.NullOr(Schema.String),
  advancedOpen: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
type SourceControlSettingsModel = typeof SourceControlSettingsModel.Type;

const saveProjectPatch = (patch: typeof ClientServerSettingsPatch.Type) =>
  SaveProjectSourceControl.make({ patch }).pipe(
    Command.map((error) => SourceControlSettingsMessage.CompletedSaveSettings({ error })),
  );

const saveToken = (kind: string, patch: AgentsSourceControlPatch) =>
  SaveSourceControlSettings.make({ patch }).pipe(
    agentsResult((error) => SourceControlSettingsMessage.CompletedSaveToken({ kind, error })),
  );

/** apps/web's tracker connect: the failure shows under its own form, in the tracker's words. */
const connectTracker = (key: string, input: IssueTrackerConnectInput) =>
  ConnectIssueTracker.make({ input }).pipe(
    Command.match({
      onSuccess: () => SourceControlSettingsMessage.CompletedConnectTracker({ key, error: null }),
      onFailure: (error) =>
        SourceControlSettingsMessage.CompletedConnectTracker({
          key,
          // "" asks the page for apps/web's generic "The request failed." in the reader's language.
          error:
            (error._tag === "AgentsSourceControlRequestError"
              ? issueTrackerConnectFailure(error.cause)
              : null) ?? "",
        }),
    }),
  );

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

/** apps/web's RefreshIcon: spins while a scan runs. */
const RefreshGlyph = (h: H, refreshing: boolean, size: number) =>
  h.span
    .attr("aria-hidden", "true")
    .class("inline-flex", refreshing && "motion-safe:animate-spin")
    .children(Icons.refreshCw(h, size));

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
const RedactedAccount = (
  h: H,
  m: M,
  kind: string,
  account: string,
  revealed: boolean,
  // apps/web's signed-in app account names its toggle differently from a provider row's.
  labels: { readonly aria: string; readonly reveal: string; readonly hide: string } = {
    aria: m(msg("Toggle source control account visibility")),
    reveal: m(msg("Click to reveal account")),
    hide: m(msg("Click to hide account")),
  },
) =>
  h.button
    .attr("type", "button")
    .attr("aria-label", labels.aria)
    .attr("title", revealed ? labels.hide : labels.reveal)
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
                    ? Tooltip.Trigger(h, {
                        key: `offer:${item.kind}`,
                        label: m(msg("Offer when adding or publishing a project")),
                        render: (trigger) =>
                          Switch(h, {
                            checked: isOffered(offered, item.kind),
                            label: m(
                              msg`Offer ${{ label: item.label }} when adding or publishing a project`,
                            ),
                            onToggle: SourceControlSettingsMessage.ToggledOffered({
                              kind: item.kind,
                              offered: !isOffered(offered, item.kind),
                            }),
                            element: trigger(h.button),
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
        ? h.span.class("flex min-w-0 items-center gap-1").children(
            m(msg("Signed in as")),
            RedactedAccount(h, m, `app:${item.kind}`, item.account, revealedApp, {
              aria: m(msg("Signed-in GitHub account")),
              reveal: m(msg("Show account")),
              hide: m(msg("Hide account")),
            }),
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
        }).children(
          signIn?.status === "starting" ? Spinner(h) : null,
          failed ? m(msg("Try again")) : m(msg("Sign in with GitHub")),
        );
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
              "grid gap-4 border-t border-border bg-muted/40 px-3 py-4 sm:grid-cols-[auto_1fr] sm:items-center sm:gap-6",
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
  // Locked while saving: a successful save clears the draft, which would drop edits made mid-request.
  const saving = model.tokenSaving.includes(item.kind);
  // Translates the GitHub definition's English `tokenAccess`.
  const tokenAccess =
    definition.kind === "github"
      ? m(msg("read and write access to pull requests and contents"))
      : credentials.tokenAccess;
  // apps/web submits its token form on Enter.
  const submitOnEnter = (press: { readonly key: string }) =>
    press.key === "Enter"
      ? SourceControlSettingsMessage.PressedSaveToken({ kind: item.kind })
      : undefined;
  return h.div.class("grid gap-3").children(
    h.p.class("max-w-2xl text-xs leading-relaxed text-muted-foreground").children(
      ...withNodes(
        m(
          msg`A token saved here is used before ${{ envVar: SENTINEL_1 }} and the ${{ cliName: SENTINEL_2 }} login, so ${{ host: definition.label }} works without the ${{ cliLabel: credentials.cliLabel }}. Give it ${{ access: tokenAccess }}.`,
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
          disabled: saving,
          onUpdate: (value) =>
            SourceControlSettingsMessage.ChangedTokenHost({ kind: item.kind, host: value }),
        })
          .attr("placeholder", definition.publicHost ?? "")
          .attr("autocomplete", "off")
          .on("keydown", submitOnEnter),
      ),
      h.label.class("grid gap-1.5 text-xs font-medium text-foreground").children(
        m(msg("Token")),
        Input(h, {
          size: "sm",
          value: draft.token,
          disabled: saving,
          onUpdate: (value) =>
            SourceControlSettingsMessage.ChangedToken({ kind: item.kind, token: value }),
        })
          .attr("type", "password")
          .attr("autocomplete", "off")
          .attr("aria-label", m(msg`${{ host: definition.label }} token`))
          .on("keydown", submitOnEnter)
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
              disabled: saving,
              onPress: SourceControlSettingsMessage.PressedRemoveToken({ kind: item.kind }),
            }).children(m(msg("Remove")))
          : null,
        Button(h, {
          size: "xs",
          disabled: saving || host.length === 0 || draft.token.trim().length === 0,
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

/** What a tracker needs beside its secret, such as a Jira site and email. */
const CredentialFieldRows = (
  h: H,
  tracker: IssueTrackerConnection,
  key: string,
  values: Readonly<Record<string, string>>,
  disabled: boolean,
) =>
  (tracker.credential.fields ?? []).map((field) =>
    h.div.key(`field:${field.key}`).children(
      Settings.Row(h, {
        title: field.label,
        control: Input(h, {
          size: "sm",
          value: values[field.key] ?? "",
          disabled,
          onUpdate: (value) =>
            SourceControlSettingsMessage.ChangedTrackerField({ key, field: field.key, value }),
        })
          .attr("aria-label", field.label)
          .attr("autocomplete", "off")
          .attr("spellcheck", "false")
          .attr("placeholder", field.placeholder ?? undefined)
          .class("w-full min-w-0 @min-[32rem]/settings-row:w-56"),
      }),
    ),
  );

/** apps/web's SecretInput: commits on Enter or blur, then clears; a blank commit keeps the secret. */
const TrackerSecretInput = (
  h: H,
  m: M,
  options: {
    readonly key: string;
    readonly label: string;
    readonly draft: string;
    readonly configured: boolean;
    readonly disabled: boolean;
  },
) =>
  Input(h, {
    size: "sm",
    value: options.draft,
    disabled: options.disabled,
    onUpdate: (value) =>
      SourceControlSettingsMessage.ChangedTrackerCredential({ key: options.key, value }),
  })
    .attr("type", "password")
    .attr("autocomplete", "off")
    .attr("spellcheck", "false")
    .attr("aria-label", options.label)
    .attr(
      "placeholder",
      options.configured
        ? m(msg("Stored secret, enter a new value to replace"))
        : m(msg("Not set")),
    )
    .on("change", ({ value }) =>
      SourceControlSettingsMessage.CommittedTrackerCredential({ key: options.key, token: value }),
    )
    .class("min-w-0 flex-1");

const failureText = (h: H, text: string | null) =>
  text === null ? null : h.span.class("block text-destructive").children(text);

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
  // Locked while saving, so an edit made mid-request is not overwritten by the saved value.
  const busy = model.trackerBusy.includes(key) || model.trackerBusy.includes(addKey);
  const failure = model.trackerFailure;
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
                    ? Badge(h, { variant: "destructive", size: "sm" }).children(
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
            CredentialFieldRows(
              h,
              tracker,
              key,
              { ...tracker.fields, ...model.trackerFields[key] },
              busy,
            ),
            Settings.Row(h, {
              title: tracker.credential.label,
              description: [
                m(msg("Stored on the server.")),
                " ",
                tracker.credential.helpUrl
                  ? h.a
                      .attr("href", tracker.credential.helpUrl)
                      .attr("target", "_blank")
                      .attr("rel", "noreferrer noopener")
                      .class(inlineButtonClass())
                      .children(m(msg("Create one")), LucideIcon(h, ExternalLink, { size: 12 }))
                  : null,
                failureText(h, failure?.key === key ? failure.text : null),
              ],
              control: h.div
                .class("flex w-full min-w-0 items-center gap-2 @min-[32rem]/settings-row:w-56")
                .children(
                  TrackerSecretInput(h, m, {
                    key,
                    label: tracker.credential.label,
                    draft,
                    configured: tracker.connected,
                    disabled: busy,
                  }),
                  tracker.connected
                    ? Button(h, {
                        variant: "ghost-destructive",
                        size: "icon-sm",
                        disabled: busy,
                        onPress: SourceControlSettingsMessage.PressedDisconnectTracker({ key }),
                      })
                        .attr("aria-label", m(msg`Disconnect ${{ tracker: tracker.displayName }}`))
                        .children(Icons.x(h, 14))
                    : null,
                ),
            }),
            usable && options.projects.length > 0 && hasIssueTrackerTeams(tracker, bindings)
              ? [
                  Settings.Row(h, {
                    title: m(msg("Projects")),
                    description: m(
                      msg`Pick one or more ${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }}s for each project. Their issues list beside the repository's own, and agents file new issues in the first one unless asked for another.`,
                    ),
                  }),
                  ...options.projects.map((project) =>
                    h.div.key(project.id).children(
                      Settings.Row(h, {
                        title: project.title,
                        control: ScopePicker(h, m, {
                          tracker,
                          trackerKey: key,
                          project,
                          bound: boundIssueTrackerScopes(tracker, bindings[project.id]),
                          open: model.trackerMenu === `${key}\u0000${project.id}`,
                          disabled: model.trackerBusy.length > 0,
                        }),
                      }),
                    ),
                  ),
                ]
              : null,
            options.canAddAccount
              ? model.addingTrackerAccount === tracker.tracker
                ? [
                    ...CredentialFieldRows(
                      h,
                      tracker,
                      addKey,
                      model.trackerFields[addKey] ?? {},
                      busy,
                    ),
                    Settings.Row(h, {
                      title: tracker.credential.label,
                      description: [
                        m(msg`For the new ${{ tracker: tracker.displayName }} account.`),
                        failureText(h, failure?.key === addKey ? failure.text : null),
                      ],
                      control: h.div
                        .class("flex w-full min-w-0 @min-[32rem]/settings-row:w-56")
                        .children(
                          TrackerSecretInput(h, m, {
                            key: addKey,
                            label: tracker.credential.label,
                            draft: addDraft,
                            configured: false,
                            disabled: busy,
                          }),
                        ),
                    }),
                  ]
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
                    }).children(Icons.plus(h, 14), m(msg("Add account"))),
                  })
              : null,
          ) ?? null,
      ),
  });
};

/** apps/web's multiple Select per project: which of the tracker's scopes the project reads. */
const ScopePicker = (
  h: H,
  m: M,
  options: {
    readonly tracker: IssueTrackerConnection;
    readonly trackerKey: string;
    readonly project: ProjectItem;
    readonly bound: ReadonlyArray<string>;
    readonly open: boolean;
    readonly disabled: boolean;
  },
) => {
  const { tracker, project, bound } = options;
  const menu = `${options.trackerKey}\u0000${project.id}`;
  const scopes = issueTrackerScopeOptions(tracker, bound);
  const label = m(
    msg`${{ tracker: tracker.displayName }} ${{ scope: tracker.scopeNoun }} for ${{ project: project.title }}`,
  );
  return Menu.Root(h, {
    key: `scopes:${menu}`,
    props: {
      open: options.open,
      items: scopes.map((scope) => ({
        value: scope.key,
        label: `${scope.name} (${scope.key})`,
        checked: bound.includes(scope.key),
        disabled: !scope.addable,
      })),
      side: "bottom",
      align: "end",
    },
    onEmit: Menu.events(h, {
      onOpen: () => SourceControlSettingsMessage.OpenedTrackerScopes({ menu }),
      onClose: () => SourceControlSettingsMessage.ClosedTrackerScopes(),
      onPick: (scope, checked) =>
        SourceControlSettingsMessage.ToggledTrackerScope({
          key: options.trackerKey,
          projectId: project.id,
          scope,
          checked: checked ?? !bound.includes(scope),
        }),
    }),
    view: (parts) =>
      h.div.class("contents").children(
        Button(h, {
          variant: "outline",
          size: "sm",
          align: "between",
          disabled: options.disabled,
          element: parts.trigger({ element: h.button }),
        })
          .attr("aria-label", label)
          .class("w-full @min-[32rem]/settings-row:w-56")
          .children(
            h.span
              .class("truncate")
              .children(
                bound.length === 0
                  ? m(msg("Not bound"))
                  : bound
                      .map(
                        (scopeKey) =>
                          tracker.scopes.find((scope) => scope.key === scopeKey)?.name ?? scopeKey,
                      )
                      .join(", "),
              ),
            Icons.chevronDown(h, 14),
          ),
        Menu.Popup(h, parts).children(
          scopes.map((scope) =>
            Menu.CheckboxItem(h, parts, { value: scope.key, closeOnClick: false })
              .key(scope.key)
              .children(h.span.class("col-start-2").children(`${scope.name} (${scope.key})`)),
          ),
        ),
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

/**
 * A row's reset: in project scope apps/web shows it while the project overrides the setting and
 * clears that override; otherwise it resets the environment value.
 */
type ResetFor = (
  row: ProjectOverrideRow,
  environmentChanged: boolean,
  label: string,
  onEnvironmentReset: Msg,
) => ReturnType<typeof Settings.ResetButton<Msg>> | null;

const WritingSection = (
  h: H,
  m: M,
  settings: AgentsSourceControlSettings,
  model: SourceControlSettingsModel,
  layers: Layers,
  resetFor: ResetFor,
  projectScoped: boolean,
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
        reset: resetFor(
          "sourceControlWritingStyle",
          styleDirty,
          m(msg("Reset commit and pull request writing to default")),
          SourceControlSettingsMessage.ChangedWritingMode({ mode: "reset" }),
        ),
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
      EnvironmentRow(h, m, projectScoped, {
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
            reset: resetFor(
              "reviewGuideInstructions",
              settings.reviewGuideInstructions !== "",
              m(msg("Reset review guide instructions to default")),
              SourceControlSettingsMessage.ChangedReviewGuideInstructions({ value: "" }),
            ),
            children: [
              h.div.class("mt-3 max-w-2xl pb-3.5").children(
                Textarea(h, { size: "sm" })
                  .attr("rows", "4")
                  .attr("aria-label", m(msg("Review guide instructions")))
                  .attr(
                    "placeholder",
                    m(
                      msg(
                        "Show service interfaces before implementations. Skip test files unless they change behavior. Keep summaries to two sentences.",
                      ),
                    ),
                  )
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
            id: "follow-change-request-templates",
            title: m(msg("Follow pull request templates")),
            badge: layers("sourceControlWritingStyle", "-templates"),
            description: m(msg("Use the repository's pull request template when it has one.")),
            reset: resetFor(
              "sourceControlWritingStyle",
              !settings.followChangeRequestTemplates,
              m(msg("Reset pull request templates to default")),
              SourceControlSettingsMessage.ToggledFollowTemplates({ enabled: true }),
            ),
            control: Switch(h, {
              checked: settings.followChangeRequestTemplates,
              label: m(msg("Follow pull request templates")),
              onCheckedChange: (enabled) =>
                SourceControlSettingsMessage.ToggledFollowTemplates({ enabled }),
            }),
          }),
          Settings.Row(h, {
            id: "source-control-writer-model",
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

const RepositoriesSection = (
  h: H,
  m: M,
  settings: AgentsSourceControlSettings,
  layers: Layers,
  resetFor: ResetFor,
  projectScoped: boolean,
) =>
  Settings.Section(h, {
    title: m(msg("Repositories")),
    id: "source-control-defaults",
    children: [
      Settings.Row(h, {
        id: "automatic-pull",
        title: m(msg("Automatically pull")),
        badge: layers("defaultAutoPull"),
        description: projectScoped
          ? m(
              msg(
                "Keeps this project's default branch current when the checkout has no local changes or commits.",
              ),
            )
          : m(
              msg(
                "Keeps the default branch current when the checkout has no local changes or commits. Projects can override it.",
              ),
            ),
        reset: resetFor(
          "defaultAutoPull",
          settings.defaultAutoPull,
          m(msg("Reset default automatic pull to default")),
          SourceControlSettingsMessage.ToggledAutoPull({ enabled: false }),
        ),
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
        reset: resetFor(
          "removeAgentCreditsOnMerge",
          settings.removeAgentCreditsOnMerge,
          m(msg("Reset agent credit removal to default")),
          SourceControlSettingsMessage.ToggledRemoveAgentCredits({ enabled: false }),
        ),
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
        description: projectScoped
          ? m(msg("Pull requests in this project start with this method."))
          : m(
              msg(
                "Pull requests start with this method. Last selected reuses whatever you chose most recently on this device.",
              ),
            ),
        reset: resetFor(
          "pullRequestMergeMethod",
          settings.pullRequestMergeMethod !== null,
          m(msg("Reset default merge method to default")),
          SourceControlSettingsMessage.PickedMergeMethod({ value: "last" }),
        ),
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
    onFailure: ({ cause }) =>
      Settings.Section(h, {
        id: "issue-trackers",
        title: m(msg("Issue trackers")),
        children: [
          Settings.Row(h, {
            title: m(msg("Could not load issue trackers")),
            description: Option.match(Cause.findErrorOption(cause), {
              onNone: () => null,
              onSome: SettingsAgentsApi.settingsAgentsErrorText,
            }),
            control: Button(h, {
              variant: "outline",
              size: "xs",
              onPress: SourceControlSettingsMessage.PressedRetryTrackers(),
            }).children(m(msg("Retry"))),
          }),
        ],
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

type SaveCommand = ReturnType<typeof saveSettings> | ReturnType<typeof saveProjectPatch>;

/**
 * apps/web's scoped write: with a project picked, a setting goes into its overrides. Review
 * guides on/off is environment-wide, so its row is inert there and never reaches this.
 */
const saveCommands = (
  $: {
    readonly props: SettingsSectionProps;
    readonly queries: {
      readonly settings: AsyncResult.AsyncResult<
        AgentsSourceControlSettings,
        SettingsAgentsApi.SettingsAgentsError
      >;
    };
  },
  patch: AgentsSourceControlPatch,
): ReadonlyArray<SaveCommand> => {
  const members = projectScopeMembers($.props);
  if (members.length === 0) return [saveSettings(patch)];
  const settings = settingsOf($.queries.settings);
  const scoped = settings === null ? null : projectSourceControlPatch(settings, members, patch);
  return scoped === null ? [] : [saveProjectPatch(scoped)];
};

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
  restore: (model) => ({
    ...model,
    signIns: {},
    tokenDrafts: {},
    tokenSaving: [],
    trackerDrafts: {},
    trackerFields: {},
    trackerBusy: [],
    trackerMenu: null,
  }),
})
  .make({
    init: ($) => ({
      expanded: [],
      tokenDrafts: {},
      tokenSaving: [],
      signIns: {},
      revealed: [],
      trackerDrafts: {},
      trackerFields: {},
      trackerBusy: [],
      trackerFailure: null,
      trackerMenu: null,
      addingTrackerAccount: null,
      // apps/web opens Advanced when a settings search lands on a row inside it.
      advancedOpen:
        $.props.searchTarget === "follow-change-request-templates" ||
        $.props.searchTarget === "source-control-writer-model",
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
        if ($.model.tokenSaving.includes(kind)) return $.model;
        const tokens = settings.credentials[kind]?.tokens ?? {};
        return $.evolve({ tokenSaving: (saving) => [...saving, kind] }).run(
          // The whole map goes back; other hosts' redaction markers keep their tokens.
          saveToken(kind, hostsPatch(kind, { tokens: { ...tokens, [host]: draft.token.trim() } })),
        );
      },
      CompletedSaveToken: ($, { kind, error }) =>
        $.evolve({
          tokenSaving: (saving) => saving.filter((entry) => entry !== kind),
          error,
          // apps/web keeps the draft when the save fails, so it can be retried.
          tokenDrafts: (drafts) => {
            const draft = drafts[kind];
            return error === null && draft !== undefined
              ? { ...drafts, [kind]: { host: draft.host, token: "" } }
              : drafts;
          },
        }),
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
        if ($.model.tokenSaving.includes(kind)) return $.model;
        const tokens = settings.credentials[kind]?.tokens ?? {};
        return $.evolve({ tokenSaving: (saving) => [...saving, kind] }).run(
          saveToken(kind, hostsPatch(kind, { tokens: { ...tokens, [host]: "" } })),
        );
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
      ChangedTrackerField: ($, { key, field, value }) =>
        $.evolve({
          trackerFields: (fields) => ({ ...fields, [key]: { ...fields[key], [field]: value } }),
        }),
      CommittedTrackerCredential: ($, { key, token: value }) => {
        if (!AsyncResult.isSuccess($.queries.trackers)) return $.model;
        // A blank commit keeps the stored secret, as apps/web's SecretInput does.
        const token = value.trim();
        if (token === "" || $.model.trackerBusy.includes(key)) return $.model;
        const adding = key.startsWith("add:");
        const tracker = adding
          ? $.queries.trackers.value.trackers.find((entry) => `add:${entry.tracker}` === key)
          : allTrackers($.queries.trackers.value).find((entry) => trackerKey(entry) === key);
        if (!tracker) return $.model;
        const fields = tracker.credential.fields ?? [];
        const values = adding
          ? ($.model.trackerFields[key] ?? {})
          : { ...tracker.fields, ...$.model.trackerFields[key] };
        const missing = fields.find((field) => !values[field.key]?.trim());
        if (missing !== undefined) {
          const m = messagesFor($.reads.i18n.locale);
          return $.evolve({
            trackerFailure: {
              key,
              text: m(msg`Enter the ${{ field: missing.label.toLowerCase() }} first.`),
            },
          });
        }
        return $.evolve({
          trackerDrafts: (drafts) => ({ ...drafts, [key]: "" }),
          trackerBusy: (busy) => [...busy, key],
          trackerFailure: null,
        }).run(
          connectTracker(key, {
            tracker: tracker.tracker,
            token,
            ...(adding ? { addAccount: true } : { accountId: tracker.accountId }),
            ...(fields.length === 0
              ? {}
              : {
                  fields: Object.fromEntries(
                    fields.map((field) => [field.key, (values[field.key] ?? "").trim()]),
                  ),
                }),
          }),
        );
      },
      PressedDisconnectTracker: ($, { key }) => {
        if (!AsyncResult.isSuccess($.queries.trackers) || $.model.trackerBusy.includes(key)) {
          return $.model;
        }
        const tracker = allTrackers($.queries.trackers.value).find(
          (entry) => trackerKey(entry) === key,
        );
        if (!tracker) return $.model;
        return $.evolve({ trackerBusy: (busy) => [...busy, key], trackerFailure: null }).run(
          connectTracker(key, {
            tracker: tracker.tracker,
            accountId: tracker.accountId,
            token: null,
          }),
        );
      },
      CompletedConnectTracker: ($, { key, error }) => {
        const m = messagesFor($.reads.i18n.locale);
        const busy = $.model.trackerBusy.filter((entry) => entry !== key);
        if (error !== null) {
          return $.evolve({
            trackerBusy: busy,
            trackerFailure: { key, text: error === "" ? m(msg("The request failed.")) : error },
          });
        }
        // A new account's form closes once it is added; its drafts go with it.
        const added = key.startsWith("add:");
        return $.evolve({
          trackerBusy: busy,
          addingTrackerAccount: (current) => (added ? null : current),
          trackerFields: (fields) => {
            if (!added) return fields;
            const { [key]: _dropped, ...rest } = fields;
            return rest;
          },
        });
      },
      PressedAddTrackerAccount: ($, { key }) => $.evolve({ addingTrackerAccount: key }),
      OpenedTrackerScopes: ($, { menu }) => $.evolve({ trackerMenu: menu }),
      ClosedTrackerScopes: ($) => $.evolve({ trackerMenu: null }),
      PressedRetryTrackers: ($) => $.run(RefetchIssueTrackers.make({})),
      ToggledTrackerScope: ($, { key, projectId, scope, checked }) => {
        if (!AsyncResult.isSuccess($.queries.trackers)) return $.model;
        if ($.model.trackerBusy.some((entry) => entry.startsWith("bind:"))) return $.model;
        const list = $.queries.trackers.value;
        const tracker = allTrackers(list).find((entry) => trackerKey(entry) === key);
        if (!tracker) return $.model;
        const current = boundIssueTrackerScopes(tracker, issueTrackerBindings(list)[projectId]);
        const next = checked
          ? [...current.filter((entry) => entry !== scope), scope]
          : current.filter((entry) => entry !== scope);
        const binding = issueTrackerBindingFor(tracker, current, next);
        return $.evolve({ trackerBusy: (busy) => [...busy, `bind:${key}`] }).run(
          BindIssueTrackerProject.make({
            input: issueTrackerBindInput(projectId, tracker, binding),
          }).pipe(
            agentsResult((error) => SourceControlSettingsMessage.CompletedTrackerAction({ error })),
          ),
        );
      },
      CompletedTrackerAction: ($, { error }) =>
        $.evolve({
          error,
          trackerBusy: (busy) => busy.filter((entry) => !entry.startsWith("bind:")),
        }),
      ChangedWritingMode: ($, { mode }) => {
        if (mode === "reset") {
          return $.run(
            ...saveCommands($, {
              writingStyle: { mode: "repo_conventions", customInstructions: "" },
            }),
          );
        }
        const picked = WRITING_MODES.find((entry) => entry.value === mode);
        return picked
          ? $.run(...saveCommands($, { writingStyle: { mode: picked.value } }))
          : $.model;
      },
      ChangedCustomInstructions: ($, { value }) =>
        $.run(...saveCommands($, { writingStyle: { customInstructions: value.trim() } })),
      ToggledReviewGuides: ($, { enabled }) =>
        $.run(...saveCommands($, { reviewGuidesEnabled: enabled })),
      ChangedReviewGuideInstructions: ($, { value }) =>
        $.run(...saveCommands($, { reviewGuideInstructions: value.trim() })),
      ToggledSeparateModel: ($, { field, enabled }) => {
        const settings = settingsOf($.queries.settings);
        if (settings === null) return $.model;
        const fallback = settings.textGenerationModel ?? settings.models[0] ?? null;
        const value =
          enabled && fallback ? { instanceId: fallback.instanceId, model: fallback.model } : null;
        return $.run(
          ...saveCommands(
            $,
            field === "writer" ? { writerModel: value } : { reviewGuideModel: value },
          ),
        );
      },
      PickedModel: ($, { field, value }) => {
        const picked = parseModel(value);
        if (picked === null) return $.model;
        return $.run(
          ...saveCommands(
            $,
            field === "writer" ? { writerModel: picked } : { reviewGuideModel: picked },
          ),
        );
      },
      ToggledFollowTemplates: ($, { enabled }) =>
        $.run(...saveCommands($, { writingStyle: { followChangeRequestTemplates: enabled } })),
      ToggledAdvanced: ($) => $.evolve({ advancedOpen: (open) => !open }),
      ToggledAutoPull: ($, { enabled }) => $.run(...saveCommands($, { defaultAutoPull: enabled })),
      ToggledRemoveAgentCredits: ($, { enabled }) =>
        $.run(...saveCommands($, { removeAgentCreditsOnMerge: enabled })),
      PickedMergeMethod: ($, { value }) => {
        const method =
          value === "merge" || value === "squash" || value === "rebase" || value === "fast-forward"
            ? value
            : null;
        return $.run(...saveCommands($, { pullRequestMergeMethod: method }));
      },
      CompletedSaveSettings: ($, { error }) => $.evolve({ error }),
      PressedClearProjectOverride: ($, { row }) => {
        const settings = settingsOf($.queries.settings);
        const members = projectScopeMembers($.props);
        if (settings === null || members.length === 0) return $.model;
        return $.run(saveProjectPatch(clearProjectOverridesPatch(settings, members, row)));
      },
      DismissedError: ($) => $.evolve({ error: null }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const discovery = h.queries.discovery;
      const settings = settingsOf(h.queries.settings);
      const members = projectScopeMembers(h.props);
      const projectScoped = members.length > 0;
      const scoped = settings === null ? null : scopedSourceControl(settings, members);
      const resetFor: ResetFor = (row, environmentChanged, label, onEnvironmentReset) =>
        projectScoped
          ? settings !== null && hasProjectOverride(settings, members, row)
            ? Settings.ResetButton(h, {
                label,
                resolve: m,
                onPress: SourceControlSettingsMessage.PressedClearProjectOverride({ row }),
              })
            : null
          : environmentChanged
            ? Settings.ResetButton(h, { label, resolve: m, onPress: onEnvironmentReset })
            : null;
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
            .children(RefreshGlyph(h, discovery.waiting, 14)),
      });
      // apps/web's EmptySourceControlDiscovery.
      const emptyState = (title: string, description: string | null) =>
        Settings.Section(h, {
          id: "source-control",
          title: m(msg("Server environment")),
          children: [
            Empty(h, {
              title,
              description: description ?? undefined,
              icon: LucideIcon(h, GitPullRequestArrow, { size: 18 }),
              children: [
                Button(h, {
                  onPress: SourceControlSettingsMessage.PressedRescan(),
                  variant: "outline",
                  size: "sm",
                  disabled: discovery.waiting,
                }).children(RefreshGlyph(h, discovery.waiting, 14), m(msg("Scan"))),
              ],
            }),
          ],
        });
      return Settings.Page(h).children(
        scoped === null ? null : RepositoriesSection(h, m, scoped, layers, resetFor, projectScoped),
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
          onFailure: ({ cause }) =>
            emptyState(
              m(msg("Could not scan the server environment")),
              Option.match(Cause.findErrorOption(cause), {
                onNone: () => null,
                onSome: SettingsAgentsApi.settingsAgentsErrorText,
              }),
            ),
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
                        id: "source-control",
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
                        id: result.versionControlSystems.length > 0 ? undefined : "source-control",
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
        IssueTrackersSection(
          h,
          m,
          h.queries.trackers,
          settings,
          // apps/web binds only the environment's own projects.
          h.props.projects.filter(
            (project) =>
              project.environmentId ===
              (h.props.environmentId ?? h.props.serverSummary?.environmentId),
          ),
          model,
        ),
        scoped === null
          ? null
          : WritingSection(h, m, scoped, model, layers, resetFor, projectScoped),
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
      SaveProjectSourceControl.layer,
      StartSourceControlSignIn.layer,
      WaitSourceControlSignIn.layer,
      CancelSourceControlSignIn.layer,
      CopySourceControlText.layer,
      ConnectIssueTracker.layer,
      BindIssueTrackerProject.layer,
      RefetchIssueTrackers.layer,
      RescanSourceControl.layer,
    ]),
  );
