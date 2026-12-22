import { EnvironmentId, isManagedSettingPath, ProjectId, ThreadId } from "@t3tools/contracts";
import { AppRoute } from "../../routes.ts";
import { Command, Component, Router, Subscription, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  CodexMcpToolApproval,
  codexMcpToolApprovalKey,
  McpServerConfig,
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServers,
  type AgentMcpServerSource,
  type McpGatewayServer,
  type McpGatewayServers,
  type ServerSettings,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import {
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  isAgentMcpServerInT3,
  sortAgentMcpServers,
} from "@t3tools/client-runtime/tools-settings";
import { alwaysAllowedCount, T3_TOOLS_TITLE } from "@t3tools/client-runtime/state/shared-settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";
import { Building, Check, Globe, Pencil, Plus, Terminal, Trash2, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  GetAgentMcpServers,
  GetMcpGatewayServers,
  GetProjectMcpGatewayServers,
  GetMcpServerSettings,
  McpToolsTag,
} from "../../queries/settings/GetMcpTools.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import type { McpServerSettings } from "../../services/settings/AgentsMcpToolsApi.ts";
import {
  Button,
  Checkbox,
  Dialog,
  InlineButton,
  Input,
  LucideIcon,
  SegmentedControl,
  Select,
  Settings,
  LinkButton,
  Spinner,
  Switch,
  Textarea,
  Toast,
  Tooltip,
} from "../../ui/index.ts";
import { mcpServerStartup } from "@t3tools/client-runtime/tools-settings";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { CopyLink, McpSignIn, OpenPage } from "../thread/McpSignIn.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { projectScopeMembers } from "./DataProjectScope.ts";
import { scopeProjectKey } from "./CoreScopeSentence.ts";
import {
  configOf,
  draftOf,
  draftProblem,
  keepsSavedValue,
  McpServerDraft,
  newVariableDraft,
  type McpServerDraftProblem,
  type McpVariableDraft,
} from "./mcpServerForm.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { FoldedCard } from "./DataUi.ts";
import {
  gatewayOffImpact,
  groupMcpServers,
  classifyMcpServerGroup,
  mcpServerNote,
  mcpFailureRemoveSource,
  mcpFailureSettingPath,
  mcpStartupFailureRows,
  scopedMcpFailures,
  type McpServerGroup,
  type McpServerNote,
  type McpServerNoteTone,
  projectMcpServerConfigs,
} from "./toolsSettingsLogic.ts";

// Port of apps/web/src/components/settings/ToolsSettingsPanel.tsx and McpServerDialog.tsx.

const ALL_AGENTS = "all";

const OAuthField = Schema.Literals(["clientId", "clientSecret", "issuer", "tokenEndpoint"]);

const Form = Schema.Struct({
  kind: Schema.Literals(["add", "edit", "import"]),
  /** The server being edited or imported, as its title names it. */
  name: Schema.String,
  /** The saved config of the server being edited, whose on/off switch carries over. */
  previous: Schema.NullOr(McpServerConfig),
  /** Settings an import leaves behind. */
  dropped: Schema.Array(Schema.String),
  /** An import is off only when every agent that names it has it switched off. */
  importEnabled: Schema.optionalKey(Schema.Boolean),
  draft: McpServerDraft,
  attempted: Schema.Boolean,
  saving: Schema.Boolean,
  failure: Schema.NullOr(Schema.String),
  /** The edited server went away while this was open; a replacement with its name isn't it. */
  removed: Schema.Boolean,
});
type Form = typeof Form.Type;

const SignIn = Schema.Struct({
  server: Schema.String,
  /** The project whose own server this is; the environment's when null. */
  projectId: Schema.NullOr(ProjectId),
  phase: Schema.Literals(["starting", "ready", "finishing", "failed"]),
  url: Schema.NullOr(Schema.String),
  message: Schema.String,
  callbackUrl: Schema.String,
});

/** apps/web RemoveMcpServer's source: a T3 config, on the environment or a project, or an agent's. */
const RemoveSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("agent") }),
  Schema.Struct({
    kind: Schema.Literal("config"),
    http: Schema.Boolean,
    projectId: Schema.NullOr(ProjectId),
    projectLabel: Schema.NullOr(Schema.String),
  }),
]);
type RemoveSource = typeof RemoveSource.Type;

const ToolsSettingsMessage = UiSchema.TaggedEnum({
  PressedAddServer: {},
  PressedOpenFailureThread: { environmentId: EnvironmentId, threadId: ThreadId },
  PressedImport: { server: Schema.String, key: Schema.String },
  ChangedFormName: { value: Schema.String },
  PickedFormKind: { kind: Schema.Literals(["stdio", "http"]) },
  ChangedFormUrl: { value: Schema.String },
  ChangedFormCommand: { value: Schema.String },
  ChangedFormArgs: { value: Schema.String },
  PressedAddVariable: {},
  ChangedVariableName: { id: Schema.Number, value: Schema.String },
  ChangedVariableValue: { id: Schema.Number, value: Schema.String },
  ToggledVariableSensitive: { id: Schema.Number, checked: Schema.Boolean },
  PressedRemoveVariable: { id: Schema.Number },
  PickedClientRegistration: { manual: Schema.Boolean },
  ChangedOAuthField: { field: OAuthField, value: Schema.String },
  PressedSubmitForm: {},
  ClosedForm: {},
  CompletedSaveForm: { error: Schema.NullOr(Schema.String) },
  NoticedEditedServerRemoved: { name: Schema.String },
  CheckedSignInNext: { server: Schema.NullOr(Schema.String) },
  PressedSignIn: { server: Schema.String, projectId: Schema.NullOr(ProjectId) },
  StartedSignIn: { server: Schema.String, url: Schema.String },
  FailedSignIn: { server: Schema.String, message: Schema.String },
  ChangedCallbackUrl: { value: Schema.String },
  SubmittedCallbackUrl: {},
  FinishedSignIn: { server: Schema.String },
  ClosedSignIn: {},
  PressedOpenSignInPage: {},
  PressedCopySignInLink: {},
  PressedSignOut: { server: Schema.String, projectId: Schema.NullOr(ProjectId) },
  CompletedSignOut: { server: Schema.String, error: Schema.NullOr(Schema.String) },
  PressedRecheck: {},
  PressedRetryAgents: {},
  PressedEdit: { server: Schema.String },
  PressedTurnOnAgentServer: { server: Schema.String },
  /** A T3 server switched off, such as an import every agent had off, turned back on. */
  PressedTurnOnServer: { server: Schema.String },
  CompletedTurnOnAgentServer: { server: Schema.String, error: Schema.NullOr(Schema.String) },
  ToggledServerEager: { server: Schema.String, eager: Schema.Boolean },
  CompletedServerEager: { server: Schema.String, error: Schema.NullOr(Schema.String) },
  PressedRemove: { server: Schema.String, source: RemoveSource },
  ClosedRemove: {},
  ConfirmedRemove: {},
  CompletedRemove: { server: Schema.String, error: Schema.NullOr(Schema.String) },
  OpenedAgentFilter: {},
  ClosedAgentFilter: {},
  PickedAgentFilter: { value: Schema.String },
  ToggledToolApprovals: {},
  PressedRevokeToolApprovals: { approvals: Schema.Array(CodexMcpToolApproval) },
  FailedRevokeToolApprovals: { message: Schema.String },
});
type Msg = typeof ToolsSettingsMessage.Type;
type H = Html.H<Msg>;

const errorText = (error: SettingsAgentsApi.SettingsAgentsError) =>
  SettingsAgentsApi.settingsAgentsErrorText(error);

class SaveServer extends Command.Service<SaveServer>()("settings/ToolsSettings/SaveServer", {
  args: { name: Schema.String, config: McpServerConfig, signOutFirst: Schema.Boolean },
  success: Schema.Void,
  error: SettingsAgentsApi.SettingsAgentsError,
  mode: "queue",
  invalidates: () => [McpToolsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      // T3's sign-in belongs to the server's address: a new one would strand the old grant, out
      // of reach of Sign out and Remove, and moving back would revive it. So it goes first.
      return ({ name, config, signOutFirst }) =>
        Effect.andThen(
          signOutFirst ? api.mcpSignOut(name) : Effect.void,
          api.saveMcpServer(name, config),
        );
    }),
  );
}

class RemoveServer extends Command.Service<RemoveServer>()("settings/ToolsSettings/RemoveServer", {
  args: { name: Schema.String, source: RemoveSource },
  success: Schema.Void,
  error: SettingsAgentsApi.SettingsAgentsError,
  mode: "queue",
  invalidates: () => [McpToolsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      // The sign-in goes first: a removed server's grant would outlive it, unreachable. It stays
      // while another config uses it.
      return ({ name, source }) => {
        if (source.kind === "agent") return api.setAgentMcpServerOff(name, true);
        const { projectId } = source;
        return Effect.andThen(
          source.http ? api.mcpSignOut(name, projectId) : Effect.void,
          projectId === null
            ? api.saveMcpServer(name, null)
            : api.removeProjectMcpServer(name, projectId),
        );
      };
    }),
  );
}

class SetServerEager extends Command.Service<SetServerEager>()(
  "settings/ToolsSettings/SetServerEager",
  {
    args: { name: Schema.String, eager: Schema.Boolean },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ name, eager }) => api.setMcpServerEager(name, eager);
    }),
  );
}

class TurnOnAgentServer extends Command.Service<TurnOnAgentServer>()(
  "settings/ToolsSettings/TurnOnAgentServer",
  {
    args: { name: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ name }) => api.turnAgentMcpServerOn(name);
    }),
  );
}

class RevokeToolApprovals extends Command.Service<RevokeToolApprovals>()(
  "settings/ToolsSettings/RevokeToolApprovals",
  {
    args: { approvals: Schema.Array(CodexMcpToolApproval) },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ approvals }) => api.revokeToolApprovals(approvals);
    }),
  );
}

class SignOutServer extends Command.Service<SignOutServer>()(
  "settings/ToolsSettings/SignOutServer",
  {
    args: { name: Schema.String, projectId: Schema.NullOr(ProjectId) },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ name, projectId }) => api.mcpSignOut(name, undefined, projectId);
    }),
  );
}

class StartSignIn extends Command.Service<StartSignIn>()("settings/ToolsSettings/StartSignIn", {
  args: { name: Schema.String, projectId: Schema.NullOr(ProjectId) },
  success: Schema.String,
  error: SettingsAgentsApi.SettingsAgentsError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ name, projectId }) => api.mcpSignInStart(name, projectId);
    }),
  );
}

class CompleteSignIn extends Command.Service<CompleteSignIn>()(
  "settings/ToolsSettings/CompleteSignIn",
  {
    args: {
      name: Schema.String,
      callbackUrl: Schema.String,
      projectId: Schema.NullOr(ProjectId),
    },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "switch",
    invalidates: () => [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ name, callbackUrl, projectId }) =>
        api.mcpSignInComplete(name, callbackUrl, projectId);
    }),
  );
}

/** A server just added at an address signs in as soon as the environment says it offers one. */
class CheckSignInNext extends Command.Service<CheckSignInNext>()(
  "settings/ToolsSettings/CheckSignInNext",
  { args: { name: Schema.String }, success: Schema.NullOr(Schema.String) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ name }) =>
        api.mcpGatewayServers.pipe(
          Effect.map(({ servers }) =>
            servers.some((server) => server.name === name && offersSignIn(server)) ? name : null,
          ),
          Effect.orElseSucceed(() => null),
        );
    }),
  );
}

const Recheck = Command.make("settings/ToolsSettings/Recheck", { args: {} }, () =>
  GetMcpGatewayServers.invalidate().pipe(Effect.as(Component.noop)),
);

const RereadAgents = Command.make("settings/ToolsSettings/RereadAgents", { args: {} }, () =>
  GetAgentMcpServers.invalidate().pipe(Effect.as(Component.noop)),
);

const offersSignIn = (server: McpGatewayServer) =>
  server.signIn === "signed-out" && server.unavailable === undefined;

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
const configOfName = (configs: McpServerSettings["configs"], name: string) =>
  Object.hasOwn(configs, name) ? configs[name] : undefined;

const updateDraft = (form: Form | null, patch: Partial<McpServerDraft>): Form | null =>
  form === null ? null : { ...form, draft: { ...form.draft, ...patch } };

const updateVariable = (
  form: Form | null,
  id: number,
  patch: Partial<McpVariableDraft>,
): Form | null =>
  form === null
    ? null
    : updateDraft(form, {
        variables: form.draft.variables.map((variable) =>
          variable.id === id ? { ...variable, ...patch } : variable,
        ),
      });

const takenNames = (form: Form, configs: McpServerSettings["configs"]) =>
  new Set(Object.keys(configs).filter((name) => form.kind !== "edit" || name !== form.name));

// Another client or an agent can remove the server while this is open, and saving would add it
// back. Once gone it stays gone, so a replacement with the same name is never overwritten.
const removedWhileEditing = (form: Form, configs: McpServerSettings["configs"]) =>
  form.kind === "edit" && (form.removed || !Object.hasOwn(configs, form.name));

const agentServerKey = (server: AgentMcpServer) =>
  `${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`;

/** The agents found, once each, in the order they first appear. */
const agentsOf = (sources: ReadonlyArray<AgentMcpServerSource>) => [
  ...new Map(sources.map((source) => [source.driver, source])).values(),
];

const toast = (title: string, variant: "success" | "error", description?: string) =>
  Toast.add({
    id: "mcp-servers",
    variant,
    title,
    ...(description === undefined ? {} : { description }),
  });

const TOOLS_GRID_ACTIONS =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content_max-content]";
const TOOLS_GRID_READONLY =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content]";
const AGENT_GRID =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_minmax(9rem,11.5rem)_max-content]";
const SUBGRID_ROW =
  "@min-[42rem]/tools-table:col-span-full @min-[42rem]/tools-table:grid-cols-subgrid @min-[42rem]/tools-table:gap-x-4";
const HEADER_ROW =
  "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center";
const ROW =
  "grid min-h-10.5 items-center gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5";
const FOCUS_RING =
  "rounded-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

const NOTE_DOT_CLASS: Readonly<Record<McpServerNoteTone, string>> = {
  ready: "bg-muted-foreground/45",
  muted: "bg-muted-foreground/30",
  warning: "bg-warning",
  error: "bg-destructive",
};

/** Text with a tooltip; `focusable` puts it in the tab order so keyboards reach the tooltip. */
const TipText = (
  h: H,
  options: {
    readonly key: string;
    readonly label: string;
    readonly focusable?: boolean | undefined;
    readonly variant?: "code" | undefined;
    readonly align?: "start" | undefined;
    readonly popupClass?: string | undefined;
    readonly class: string;
    readonly children: View.Children<Msg, never>;
  },
) =>
  Tooltip.Trigger(h, {
    key: options.key,
    label: options.label,
    variant: options.variant,
    align: options.align,
    popupClass: options.popupClass,
    render: (trigger) =>
      trigger(h.button)
        .attr("type", "button")
        .attr("tabindex", options.focusable === true ? undefined : "-1")
        .class(
          "cursor-default text-left",
          options.focusable === true ? FOCUS_RING : "outline-none",
          options.class,
        )
        .children(options.children),
  });

/**
 * An edit control that can't be used: an administrator's lock, or what this connection or scope
 * can't change. It stays focusable so hover and keyboard focus still explain why it is off.
 */
const EditControl = (
  h: H,
  key: string,
  reason: string | undefined,
  control: Tooltip.TriggerTarget<Msg>,
) => (reason === undefined ? control : Tooltip.Trigger(h, { key, label: reason, control }));

/** A server's name with its icon: the one it advertises or its site's, else what kind it is. */
const ServerTitle = (
  h: H,
  key: string,
  name: string,
  icon: string | undefined,
  command: boolean,
  dimmed = false,
) =>
  h.span.class("flex min-w-0 items-center gap-2").children(
    icon === undefined
      ? h.span
          .class("inline-flex shrink-0 text-muted-foreground", dimmed ? "opacity-55" : "")
          .children(LucideIcon(h, command ? Terminal : Globe, { size: 16 }))
      : h.img
          .attr("src", icon)
          .attr("alt", "")
          .class("size-4 shrink-0 rounded-sm", dimmed ? "opacity-55" : ""),
    TipText(h, {
      key: `name:${key}`,
      label: name,
      align: "start",
      class: [
        "min-w-0 truncate text-sm leading-5 font-medium",
        dimmed ? "text-muted-foreground" : "text-foreground",
      ].join(" "),
      children: [name],
    }),
  );

const AgentIcons = (h: H, sources: ReadonlyArray<AgentMcpServerSource>, dimmed: boolean) =>
  h.span
    .attr("aria-hidden", "true")
    .class("inline-flex shrink-0 items-center gap-1", dimmed ? "opacity-60" : "")
    .children(
      agentsOf(sources).map((source) =>
        h.span
          .key(source.driver)
          .class("contents")
          .children(
            ProviderIcon(h, { driver: source.driver, displayName: source.agent, size: 14 }),
          ),
      ),
    );

const AddressText = (h: H, key: string, summary: string) =>
  TipText(h, {
    key: `address:${key}`,
    label: summary,
    variant: "code",
    align: "start",
    class: "block w-full truncate font-mono text-xs leading-5 text-muted-foreground",
    children: [summary],
  });

function noteCopy(
  note: McpServerNote,
  project: boolean,
  m: M,
): { readonly label: string; readonly detail: string } {
  switch (note.kind) {
    case "signed-in-turned-off":
      return {
        label: m(msg({ context: "MCP server status" })`Turned off`),
        detail: m(msg("Turned off in settings. T3 Code still holds its sign-in.")),
      };
    case "signed-in-local":
      return {
        label: m(msg({ context: "MCP server runs locally as a command" })`Local`),
        detail: m(msg("Runs on this machine. T3 Code still holds its sign-in.")),
      };
    case "signed-in-insecure":
      return {
        label: m(msg({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`),
        detail: m(
          msg(
            "Plain HTTP to another machine; T3 Code won't send it a sign-in. T3 Code still holds its sign-in.",
          ),
        ),
      };
    case "unreachable":
      if (note.unreachableReason === "untrusted-certificate") {
        return {
          label: m(msg({ context: "MCP server status" })`Untrusted certificate`),
          detail: m(
            msg(
              "T3 Code couldn't verify the MCP server's TLS certificate when checking for sign-in. If you use a private CA, set NODE_EXTRA_CA_CERTS to its PEM file and restart the T3 Code server.",
            ),
          ),
        };
      }
      return {
        label: m(msg({ context: "MCP server did not answer" })`Unreachable`),
        detail: m(msg("Couldn't reach it to check for a sign-in.")),
      };
    case "headers":
      return {
        label: m(
          msg({ context: "MCP server authenticates via custom HTTP headers" })`Uses headers`,
        ),
        detail: project
          ? m(msg("Uses the headers set here. Every agent in this project gets it."))
          : m(msg("Uses the headers set here. Every agent gets it.")),
      };
    case "no-sign-in":
      return {
        label: m(msg({ context: "MCP server needs no OAuth sign-in" })`No sign-in`),
        detail: project
          ? m(msg("Needs no sign-in. Every agent in this project gets it."))
          : m(msg("Needs no sign-in. Every agent gets it.")),
      };
    case "local":
      return {
        label: m(msg({ context: "MCP server runs locally as a command" })`Local`),
        detail: m(msg("Runs on this machine; agents start it themselves.")),
      };
    case "insecure":
      return {
        label: m(msg({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`),
        detail: m(msg("Plain HTTP to another machine; T3 Code won't send it a sign-in.")),
      };
    case "turned-off":
      return {
        label: m(msg({ context: "MCP server status" })`Turned off`),
        detail: m(msg("Turned off in settings.")),
      };
  }
}

const NoteBadge = (h: H, key: string, note: McpServerNote, project: boolean, m: M) => {
  const { label, detail } = noteCopy(note, project, m);
  return TipText(h, {
    key,
    label: detail,
    focusable: true,
    class: "inline-flex max-w-full items-center gap-1.5 text-xs leading-5 text-muted-foreground",
    children: [
      h.span
        .attr("aria-hidden", "true")
        .class("size-2 shrink-0 rounded-full", NOTE_DOT_CLASS[note.tone]),
      h.span.class("truncate").children(label),
    ],
  });
};

const groupLabel = (group: McpServerGroup, m: M) => {
  switch (group) {
    case "signed-in":
      return m(msg({ context: "MCP server group heading" })`Signed in`);
    case "needs-sign-in":
      return m(msg({ context: "MCP server group heading" })`Needs sign-in`);
    case "other":
      return m(msg({ context: "MCP server group heading" })`Other servers`);
  }
};

const GatewayOffRow = (h: H, impact: "sign-in-and-use" | "sign-in" | "use", m: M) =>
  h.div
    .class(
      "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 first:rounded-t-xl",
    )
    .children(
      h.p
        .class("min-w-0 text-xs text-muted-foreground")
        .children(
          impact === "sign-in"
            ? m(msg("The MCP gateway is off, so you can't sign in here."))
            : impact === "use"
              ? m(msg("The MCP gateway is off, so agents don't use these sign-ins."))
              : m(msg("The MCP gateway is off. Turn it on in Labs to use sign-ins here.")),
        ),
      LinkButton(h, {
        href: "/settings/labs#mcp-gateway-beta",
        external: false,
        variant: "outline",
        size: "sm",
      }).children(m(msg("Open Labs"))),
    );

const ColumnHeader = (h: H, columns: ReadonlyArray<string>, rounded: boolean) =>
  h.div
    .attr("aria-hidden", "true")
    .class(HEADER_ROW, rounded ? "rounded-t-xl" : "", SUBGRID_ROW)
    .children(columns.map((column, index) => h.span.key(String(index)).children(column)));

const LoadingTitle = (h: H, text: string, m: M) =>
  h.span
    .class("inline-flex items-center gap-2")
    .children(Spinner(h, { size: 14, tone: "muted", resolve: m }), text);

function problemText(problem: McpServerDraftProblem, m: M) {
  switch (problem.field) {
    case "name":
      return problem.reason === "taken"
        ? m(msg("T3 Code already has a server with this name."))
        : m(msg("Use lowercase letters, digits, - and _, starting with a letter."));
    case "command":
      return m(msg("Enter the command that starts the server."));
    case "url":
      return problem.reason === "missing"
        ? m(msg("Enter the server's URL."))
        : m(msg("Enter an http:// or https:// URL."));
    case "clientId":
      return m(msg("Enter the client ID you registered."));
    case "issuer":
    case "tokenEndpoint":
      return m(msg("Enter an http:// or https:// URL."));
    case "variable":
      return problem.reason === "name"
        ? m(msg("Give it a name without spaces."))
        : problem.reason === "duplicate"
          ? m(msg("This name is already used above."))
          : m(msg("Enter a value, or remove it."));
  }
}

const ProblemLine = (h: H, problem: McpServerDraftProblem | undefined, m: M) =>
  problem === undefined
    ? null
    : h.span
        .attr("role", "alert")
        .class("text-xs text-destructive-foreground")
        .children(problemText(problem, m));

const Field = (
  h: H,
  label: string,
  problem: McpServerDraftProblem | undefined,
  control: View.Input<Msg>,
  m: M,
) =>
  h.label
    .class("grid gap-1.5 text-sm")
    .children(h.span.class("font-medium").children(label), control, ProblemLine(h, problem, m));

const VariableRow = (
  h: H,
  variable: McpVariableDraft,
  http: boolean,
  problem: McpServerDraftProblem | undefined,
  m: M,
) => {
  const saved = keepsSavedValue(variable);
  return h.div
    .key(String(variable.id))
    .class("grid gap-1")
    .children(
      h.div.class("flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap").children(
        Input(h, {
          size: "sm",
          value: variable.name,
          invalid: problem?.reason === "name" || problem?.reason === "duplicate",
          onUpdate: (value) => ToolsSettingsMessage.ChangedVariableName({ id: variable.id, value }),
        })
          .class("sm:w-44 sm:shrink-0")
          .attr("autocomplete", "off")
          .attr("spellcheck", "false")
          // oxlint-disable-next-line t3code/no-untranslated-copy -- example names, which stay English
          .attr("placeholder", http ? "Authorization" : "API_KEY")
          .attr("aria-label", http ? m(msg("Header name")) : m(msg("Variable name"))),
        Input(h, {
          size: "sm",
          value: variable.value,
          invalid: problem?.reason === "value",
          onUpdate: (value) =>
            ToolsSettingsMessage.ChangedVariableValue({ id: variable.id, value }),
        })
          .class("min-w-0 flex-1")
          .attr("type", variable.sensitive ? "password" : "text")
          .attr("autocomplete", "off")
          .attr("spellcheck", "false")
          .attr("placeholder", saved ? m(msg("Saved. Type to replace it.")) : m(msg("Value")))
          .attr(
            "aria-label",
            http
              ? m(msg`Value of header ${{ name: variable.name }}`)
              : m(msg`Value of ${{ name: variable.name }}`),
          ),
        h.label.class("flex shrink-0 items-center gap-2 text-sm").children(
          Checkbox(h, {
            key: `secret-${variable.id}`,
            checked: variable.sensitive,
            // A saved secret becomes plain text only once its value is typed again.
            disabled: saved,
            onCheckedChange: (checked) =>
              ToolsSettingsMessage.ToggledVariableSensitive({ id: variable.id, checked }),
          }),
          m(msg("Secret")),
        ),
        Button(h, {
          size: "icon-sm",
          variant: "ghost-destructive",
          onPress: ToolsSettingsMessage.PressedRemoveVariable({ id: variable.id }),
        })
          .attr("aria-label", http ? m(msg("Remove header")) : m(msg("Remove variable")))
          .children(LucideIcon(h, X, { size: 14 })),
      ),
      ProblemLine(h, problem, m),
    );
};

const FormDialog = (h: H, form: Form, configs: McpServerSettings["configs"], m: M) => {
  const { draft } = form;
  const problem = form.attempted ? draftProblem(draft, takenNames(form, configs)) : undefined;
  const at = (field: McpServerDraftProblem["field"]) =>
    problem?.field === field ? problem : undefined;
  const http = draft.kind === "http";
  const urlInput = (
    value: string,
    field: "url" | "issuer" | "tokenEndpoint",
    onUpdate: (value: string) => Msg,
  ) =>
    Input(h, { value, invalid: problem?.field === field, onUpdate })
      .attr("inputmode", "url")
      .attr("autocomplete", "off")
      .attr("spellcheck", "false")
      .attr("placeholder", "https://");
  return Dialog.Root(h, {
    key: "mcp-server-form",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => ToolsSettingsMessage.ClosedForm() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              form.kind === "add"
                ? m(msg("Add an MCP server"))
                : form.kind === "edit"
                  ? m(msg`Edit ${{ server: form.name }}`)
                  : m(msg`Add ${{ server: form.name }} to T3 Code`),
            ),
            Dialog.Description(h, dialog).children(
              form.kind === "import"
                ? m(msg("Every agent gets it from T3 Code. The agent's own config stays as it is."))
                : m(msg("Every agent in this environment gets it.")),
            ),
          ),
          Dialog.Panel(h).children(
            h.form
              .attr("id", "mcp-server-form")
              .attr("novalidate", "")
              .class("grid gap-4")
              .on("submit", () => ToolsSettingsMessage.PressedSubmitForm(), {
                preventDefault: true,
              })
              .children(
                Field(
                  h,
                  m(msg("Name")),
                  at("name"),
                  Input(h, {
                    value: draft.name,
                    disabled: form.kind === "edit",
                    invalid: problem?.field === "name",
                    onUpdate: (value) => ToolsSettingsMessage.ChangedFormName({ value }),
                  })
                    .attr("autocomplete", "off")
                    .attr("spellcheck", "false"),
                  m,
                ),
                form.kind === "add"
                  ? SegmentedControl(h, {
                      key: "mcp-server-kind",
                      label: m(msg("How T3 Code reaches it")),
                      value: draft.kind,
                      options: [
                        { value: "stdio", label: m(msg("Command")) },
                        { value: "http", label: m(msg("URL")) },
                      ],
                      onChange: (kind) => ToolsSettingsMessage.PickedFormKind({ kind }),
                    })
                  : null,
                http
                  ? Field(
                      h,
                      m(msg("URL")),
                      at("url"),
                      urlInput(draft.url, "url", (value) =>
                        ToolsSettingsMessage.ChangedFormUrl({ value }),
                      ),
                      m,
                    )
                  : h.div.class("contents").children(
                      Field(
                        h,
                        m(msg("Command")),
                        at("command"),
                        Input(h, {
                          value: draft.command,
                          invalid: problem?.field === "command",
                          onUpdate: (value) => ToolsSettingsMessage.ChangedFormCommand({ value }),
                        })
                          .attr("autocomplete", "off")
                          .attr("spellcheck", "false")
                          .attr("placeholder", "npx"),
                        m,
                      ),
                      Field(
                        h,
                        m(msg("Arguments, one per line")),
                        undefined,
                        Textarea(h)
                          .attr("rows", "3")
                          .attr("spellcheck", "false")
                          .value(draft.args)
                          .on("input", ({ value }) =>
                            ToolsSettingsMessage.ChangedFormArgs({ value }),
                          ),
                        m,
                      ),
                    ),
                h.div.class("grid gap-2").children(
                  h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                    h.span
                      .class("grow basis-0 text-sm font-medium")
                      .children(http ? m(msg("Headers")) : m(msg("Environment variables"))),
                    Button(h, {
                      type: "button",
                      size: "sm",
                      variant: "outline",
                      onPress: ToolsSettingsMessage.PressedAddVariable(),
                    }).children(
                      LucideIcon(h, Plus, { size: 14 }),
                      http ? m(msg("Add header")) : m(msg("Add variable")),
                    ),
                  ),
                  draft.variables.map((variable) =>
                    VariableRow(
                      h,
                      variable,
                      http,
                      problem?.field === "variable" && problem.id === variable.id
                        ? problem
                        : undefined,
                      m,
                    ),
                  ),
                  h.p
                    .class("text-xs text-muted-foreground")
                    .children(
                      m(
                        msg`Write ${{ name: "${NAME}" }} to read a value from the environment's variables instead of saving it here.`,
                      ),
                    ),
                ),
                http
                  ? h.div.class("grid gap-3").children(
                      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                        h.span.class("text-sm font-medium").children(m(msg("Client registration"))),
                        SegmentedControl(h, {
                          key: "mcp-client-registration",
                          label: m(msg("Client registration")),
                          value: draft.oauth.manual ? "manual" : "automatic",
                          options: [
                            { value: "automatic", label: m(msg("Automatic")) },
                            { value: "manual", label: m(msg("Manual")) },
                          ],
                          onChange: (choice) =>
                            ToolsSettingsMessage.PickedClientRegistration({
                              manual: choice === "manual",
                            }),
                        }),
                      ),
                      h.p
                        .class("text-xs text-muted-foreground")
                        .children(
                          draft.oauth.manual
                            ? m(
                                msg(
                                  "Use a client you registered with the server, for servers such as Google's that don't let T3 Code register one.",
                                ),
                              )
                            : m(
                                msg(
                                  "T3 Code registers a client itself when the server signs in with OAuth and allows it.",
                                ),
                              ),
                        ),
                      draft.oauth.manual
                        ? h.div.class("contents").children(
                            Field(
                              h,
                              m(msg("Client ID")),
                              at("clientId"),
                              Input(h, {
                                value: draft.oauth.clientId,
                                invalid: problem?.field === "clientId",
                                onUpdate: (value) =>
                                  ToolsSettingsMessage.ChangedOAuthField({
                                    field: "clientId",
                                    value,
                                  }),
                              })
                                .attr("autocomplete", "off")
                                .attr("spellcheck", "false"),
                              m,
                            ),
                            Field(
                              h,
                              m(msg("Client secret")),
                              undefined,
                              Input(h, {
                                value: draft.oauth.clientSecret,
                                onUpdate: (value) =>
                                  ToolsSettingsMessage.ChangedOAuthField({
                                    field: "clientSecret",
                                    value,
                                  }),
                              })
                                .attr("type", "password")
                                .attr("autocomplete", "off")
                                .attr("spellcheck", "false")
                                .attr(
                                  "placeholder",
                                  draft.oauth.secretSaved
                                    ? m(msg("Saved. Type to replace it."))
                                    : m(msg("Only if the client has one")),
                                ),
                              m,
                            ),
                            Field(
                              h,
                              m(msg("Issuer, if not the server's own")),
                              at("issuer"),
                              urlInput(draft.oauth.issuer, "issuer", (value) =>
                                ToolsSettingsMessage.ChangedOAuthField({ field: "issuer", value }),
                              ),
                              m,
                            ),
                            Field(
                              h,
                              m(msg("Token endpoint, if not on the issuer's address")),
                              at("tokenEndpoint"),
                              urlInput(draft.oauth.tokenEndpoint, "tokenEndpoint", (value) =>
                                ToolsSettingsMessage.ChangedOAuthField({
                                  field: "tokenEndpoint",
                                  value,
                                }),
                              ),
                              m,
                            ),
                          )
                        : null,
                    )
                  : null,
                form.kind === "import" && form.dropped.length > 0
                  ? h.p
                      .class("text-xs text-muted-foreground")
                      .children(
                        m(
                          msg`T3 Code doesn't keep these settings: ${{ settings: form.dropped.join(", ") }}.`,
                        ),
                      )
                  : null,
                removedWhileEditing(form, configs)
                  ? h.p
                      .attr("role", "alert")
                      .class("text-sm text-destructive-foreground")
                      .children(m(msg("This MCP server no longer exists.")))
                  : null,
                form.failure === null
                  ? null
                  : h.p
                      .attr("role", "alert")
                      .class("text-sm text-destructive-foreground")
                      .children(form.failure),
              ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, { variant: "outline", onPress: ToolsSettingsMessage.ClosedForm() }).children(
              m(msg("Cancel")),
            ),
            Button(h, {
              type: "submit",
              disabled: form.saving || removedWhileEditing(form, configs),
            })
              .attr("form", "mcp-server-form")
              .attr("aria-busy", form.saving ? "true" : undefined)
              .children(form.kind === "edit" ? m(msg("Save")) : m(msg("Add server"))),
          ),
        ],
      }),
  });
};

const SignInDialog = (h: H, signIn: typeof SignIn.Type, m: M) =>
  Dialog.Root(h, {
    key: "mcp-gateway-sign-in",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => ToolsSettingsMessage.ClosedSignIn() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "default",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg`Sign in to ${{ server: signIn.server }}`)),
            Dialog.Description(h, dialog).children(
              m(
                msg(
                  "Approve access in your browser. It then opens a page that may not load: copy that page's address and paste it here.",
                ),
              ),
            ),
          ),
          Dialog.Panel(h).children(
            signIn.phase === "starting"
              ? h.p.class("text-sm text-muted-foreground").children(m(msg("Starting the sign-in…")))
              : null,
            signIn.url === null
              ? null
              : h.form
                  .attr("id", "mcp-gateway-sign-in-form")
                  .class("grid gap-4")
                  .on("submit", () => ToolsSettingsMessage.SubmittedCallbackUrl(), {
                    preventDefault: true,
                  })
                  .children(
                    h.div.class("flex flex-wrap gap-2").children(
                      Button(h, {
                        variant: "outline",
                        size: "sm",
                        onPress: ToolsSettingsMessage.PressedOpenSignInPage(),
                      }).children(m(msg("Open sign-in page"))),
                      Button(h, {
                        variant: "ghost",
                        size: "sm",
                        onPress: ToolsSettingsMessage.PressedCopySignInLink(),
                      }).children(m(msg("Copy link"))),
                    ),
                    h.label.class("grid gap-1.5 text-sm").children(
                      m(msg("Address of the page your browser opened")),
                      Input(h, {
                        value: signIn.callbackUrl,
                        disabled: signIn.phase === "finishing",
                        onUpdate: (value) => ToolsSettingsMessage.ChangedCallbackUrl({ value }),
                      })
                        .attr("inputmode", "url")
                        .attr("autocomplete", "off")
                        .attr("spellcheck", "false")
                        .attr("maxlength", "16384"),
                    ),
                  ),
            signIn.phase === "failed"
              ? h.p
                  .attr("role", "alert")
                  .class("mt-3 text-sm text-destructive-foreground")
                  .children(signIn.message)
              : null,
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: "outline",
              onPress: ToolsSettingsMessage.ClosedSignIn(),
            }).children(m(msg("Cancel"))),
            signIn.url === null && signIn.phase === "failed"
              ? Button(h, {
                  onPress: ToolsSettingsMessage.PressedSignIn({
                    server: signIn.server,
                    projectId: signIn.projectId,
                  }),
                }).children(m(msg("Try again")))
              : Button(h, {
                  type: "submit",
                  disabled:
                    signIn.url === null ||
                    signIn.phase === "finishing" ||
                    signIn.callbackUrl.trim().length === 0,
                })
                  .attr("form", "mcp-gateway-sign-in-form")
                  .children(m(msg("Finish sign-in"))),
          ),
        ],
      }),
  });

/** apps/web RemoveMcpServer's button: an icon on a server's row, labelled in Needs attention. */
const RemoveButton = (
  h: H,
  m: M,
  server: string,
  source: RemoveSource,
  disabled: boolean,
  focusableWhenDisabled: boolean,
  compact: boolean,
) =>
  Button(h, {
    variant: compact ? "ghost" : "outline",
    size: compact ? "icon-sm" : "sm",
    disabled,
    focusableWhenDisabled,
    onPress: ToolsSettingsMessage.PressedRemove({ server, source }),
  })
    .attr("aria-label", m(msg`Remove ${{ server }} from T3 Code`))
    .children(LucideIcon(h, Trash2, { size: 16 }), compact ? null : m(msg("Remove")));

const RemoveDialog = (h: H, server: string, source: RemoveSource, busy: boolean, m: M) =>
  Dialog.AlertRoot(h, {
    key: "remove-mcp-server",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => (busy ? undefined : ToolsSettingsMessage.ClosedRemove()),
    }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(m(msg`Remove ${{ server }}?`)),
            Dialog.Description(h, dialog).children(
              source.kind === "config" &&
                source.projectLabel !== null &&
                h.span.class("block break-all").children(source.projectLabel),
              source.kind === "agent"
                ? m(
                    msg(
                      "Agents in T3 Code will stop loading this server. The original config stays in place. You can turn it back on under Found in your agents.",
                    ),
                  )
                : source.http
                  ? m(msg("T3 Code signs out unless another configuration uses this sign-in."))
                  : m(msg("Agents stop getting it from T3 Code.")),
            ),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              disabled: busy,
              onPress: ToolsSettingsMessage.ClosedRemove(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              variant: "destructive",
              disabled: busy,
              onPress: ToolsSettingsMessage.ConfirmedRemove(),
            }).children(busy ? Spinner(h, { size: 14, resolve: m }) : null, m(msg("Remove"))),
          ),
        ],
      }),
  });

export const ToolsSettings = Html.component({
  name: "ToolsSettings",
  props: SettingsSectionProps,
  model: Schema.Struct({
    form: Schema.NullOr(Form),
    signIn: Schema.NullOr(SignIn),
    signingOut: Schema.NullOr(
      Schema.Struct({ server: Schema.String, projectId: Schema.NullOr(ProjectId) }),
    ),
    /** The server whose Remove confirm is open, what it removes, and whether that is running. */
    removing: Schema.NullOr(
      Schema.Struct({ server: Schema.String, source: RemoveSource, busy: Schema.Boolean }),
    ),
    agentFilter: Schema.String,
    agentFilterOpen: Schema.Boolean,
    toolApprovalsOpen: Schema.Boolean,
  }),
  message: ToolsSettingsMessage,
  queries: {
    settings: {
      query: GetMcpServerSettings,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    gateway: {
      query: GetMcpGatewayServers,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    agents: {
      query: GetAgentMcpServers,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    // Each agent's MCP startup failures, which apps/web lists here rather than in chat.
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.environmentId === null ? undefined : { environmentId: props.environmentId },
      restore: false,
    },
    // apps/web's project section: the selected project's own servers, above the environment's.
    projectGateway: {
      query: GetProjectMcpGatewayServers,
      args: ({ props, queries }) => {
        const projectIds = projectScopeMembers(props);
        if (projectIds.length === 0) return undefined;
        const overrides = Option.getOrNull(AsyncResult.value(queries.config))?.settings
          .projectSettingsOverrides;
        return {
          environmentId: props.environmentId,
          projectIds,
          saved: JSON.stringify(projectIds.map((id) => overrides?.[id]?.mcpServers ?? null)),
        };
      },
    },
  },
  reads: { i18n: I18n },
})
  .make({
    subscriptions: ({ model, queries }) => {
      const form = model.form;
      const configs = Option.getOrNull(AsyncResult.value(queries.settings))?.configs;
      return [
        form !== null &&
          form.kind === "edit" &&
          !form.removed &&
          configs !== undefined &&
          !Object.hasOwn(configs, form.name) &&
          Subscription.make(
            `edited-server-removed:${form.name}`,
            Stream.succeed(ToolsSettingsMessage.NoticedEditedServerRemoved({ name: form.name })),
          ),
      ];
    },
    init: () => ({
      form: null,
      signIn: null,
      signingOut: null,
      removing: null,
      agentFilter: ALL_AGENTS,
      agentFilterOpen: false,
      toolApprovalsOpen: false,
    }),
    update: {
      PressedAddServer: ($) =>
        $.evolve({
          form: {
            kind: "add",
            name: "",
            previous: null,
            dropped: [],
            draft: draftOf(""),
            attempted: false,
            saving: false,
            failure: null,
            removed: false,
          },
        }),
      PressedImport: ($, { key }) => {
        const agents = Option.getOrNull(AsyncResult.value($.queries.agents));
        const settings = Option.getOrNull(AsyncResult.value($.queries.settings));
        const server = agents?.servers.find((candidate) => agentServerKey(candidate) === key);
        if (server?.transport === undefined || settings === null) return $.model;
        const name = suggestMcpServerName(server.name, new Set(Object.keys(settings.configs)));
        return $.evolve({
          form: {
            kind: "import",
            name,
            previous: null,
            dropped: server.dropped,
            importEnabled: server.sources.some((source) => source.disabled !== true),
            draft: draftOf(name, server.transport),
            attempted: false,
            saving: false,
            failure: null,
            removed: false,
          },
        });
      },
      ChangedFormName: ($, { value }) =>
        $.evolve({ form: (form) => updateDraft(form, { name: value }) }),
      PickedFormKind: ($, { kind }) => $.evolve({ form: (form) => updateDraft(form, { kind }) }),
      ChangedFormUrl: ($, { value }) =>
        $.evolve({ form: (form) => updateDraft(form, { url: value }) }),
      ChangedFormCommand: ($, { value }) =>
        $.evolve({ form: (form) => updateDraft(form, { command: value }) }),
      ChangedFormArgs: ($, { value }) =>
        $.evolve({ form: (form) => updateDraft(form, { args: value }) }),
      PressedAddVariable: ($) =>
        $.evolve({
          form: (form) =>
            form === null
              ? null
              : updateDraft(form, {
                  variables: [...form.draft.variables, newVariableDraft(form.draft)],
                }),
        }),
      ChangedVariableName: ($, { id, value }) =>
        $.evolve({ form: (form) => updateVariable(form, id, { name: value }) }),
      ChangedVariableValue: ($, { id, value }) =>
        $.evolve({ form: (form) => updateVariable(form, id, { value }) }),
      ToggledVariableSensitive: ($, { id, checked }) =>
        $.evolve({ form: (form) => updateVariable(form, id, { sensitive: checked }) }),
      PressedRemoveVariable: ($, { id }) =>
        $.evolve({
          form: (form) =>
            form === null
              ? null
              : updateDraft(form, {
                  variables: form.draft.variables.filter((variable) => variable.id !== id),
                }),
        }),
      PickedClientRegistration: ($, { manual }) =>
        $.evolve({
          form: (form) =>
            form === null ? null : updateDraft(form, { oauth: { ...form.draft.oauth, manual } }),
        }),
      ChangedOAuthField: ($, { field, value }) =>
        $.evolve({
          form: (form) =>
            form === null
              ? null
              : updateDraft(form, { oauth: { ...form.draft.oauth, [field]: value } }),
        }),
      PressedSubmitForm: ($) => {
        const form = $.model.form;
        const settings = Option.getOrNull(AsyncResult.value($.queries.settings));
        if (form === null || form.saving || settings === null) return $.model;
        const attempted = { ...form, attempted: true };
        if (removedWhileEditing(form, settings.configs)) return $.model;
        if (draftProblem(form.draft, takenNames(form, settings.configs)) !== undefined) {
          return $.evolve({ form: attempted });
        }
        const name = form.draft.name.trim();
        const config = configOf(
          form.draft,
          form.importEnabled === undefined
            ? (form.previous ?? undefined)
            : { enabled: form.importEnabled },
        );
        const previous = form.previous?.transport;
        const moved =
          previous?.type === "http" &&
          (config.transport.type !== "http" || config.transport.url !== previous.url);
        return $.evolve({ form: { ...attempted, saving: true, failure: null } }).run(
          SaveServer.make({ name, config, signOutFirst: moved }).pipe(
            Command.match({
              onSuccess: () => ToolsSettingsMessage.CompletedSaveForm({ error: null }),
              onFailure: (error) =>
                ToolsSettingsMessage.CompletedSaveForm({ error: errorText(error) }),
            }),
          ),
        );
      },
      ClosedForm: ($) => $.evolve({ form: null }),
      NoticedEditedServerRemoved: ($, { name }) =>
        $.evolve({
          form: (form) =>
            form !== null && form.kind === "edit" && form.name === name
              ? { ...form, removed: true }
              : form,
        }),
      CompletedSaveForm: ($, { error }) => {
        const form = $.model.form;
        if (form === null) return $.model;
        if (error !== null) return $.evolve({ form: { ...form, saving: false, failure: error } });
        const m = messagesFor($.reads.i18n.locale);
        const name = form.draft.name.trim();
        const next = $.evolve({ form: null }).send(
          Toast.Owner,
          toast(
            form.kind === "edit"
              ? m(msg`Saved ${{ server: name }}`)
              : m(msg`Added ${{ server: name }}`),
            "success",
          ),
        );
        return form.kind !== "edit" && form.draft.kind === "http"
          ? next.run(
              CheckSignInNext.make({ name }).pipe(
                Command.map((server) => ToolsSettingsMessage.CheckedSignInNext({ server })),
              ),
            )
          : next;
      },
      CheckedSignInNext: ($, { server }) =>
        server === null || $.model.signIn !== null
          ? $.model
          : $.evolve({
              signIn: {
                server,
                projectId: null,
                phase: "starting",
                url: null,
                message: "",
                callbackUrl: "",
              },
            }).run(signInStart(server, null)),
      PressedSignIn: ($, { server, projectId }) =>
        $.evolve({
          signIn: { server, projectId, phase: "starting", url: null, message: "", callbackUrl: "" },
        }).run(signInStart(server, projectId)),
      StartedSignIn: ($, { server, url }) =>
        $.model.signIn?.server !== server || $.model.signIn.phase !== "starting"
          ? $.model
          : $.evolve({ signIn: { ...$.model.signIn, phase: "ready", url } }),
      FailedSignIn: ($, { server, message }) =>
        $.model.signIn?.server !== server ||
        ($.model.signIn.phase !== "starting" && $.model.signIn.phase !== "finishing")
          ? $.model
          : $.evolve({ signIn: { ...$.model.signIn, phase: "failed", message } }),
      ChangedCallbackUrl: ($, { value }) =>
        $.evolve({
          signIn: (signIn) => (signIn === null ? null : { ...signIn, callbackUrl: value }),
        }),
      SubmittedCallbackUrl: ($) => {
        const signIn = $.model.signIn;
        const callbackUrl = signIn?.callbackUrl.trim() ?? "";
        if (signIn === null || signIn.url === null || callbackUrl.length === 0) return $.model;
        if (signIn.phase === "finishing") return $.model;
        const { server } = signIn;
        return $.evolve({ signIn: { ...signIn, phase: "finishing" } }).run(
          CompleteSignIn.make({ name: server, callbackUrl, projectId: signIn.projectId }).pipe(
            Command.match({
              onSuccess: () => ToolsSettingsMessage.FinishedSignIn({ server }),
              onFailure: (error) =>
                ToolsSettingsMessage.FailedSignIn({ server, message: errorText(error) }),
            }),
          ),
        );
      },
      FinishedSignIn: ($, { server }) => {
        if ($.model.signIn?.server !== server || $.model.signIn.phase !== "finishing") {
          return $.model;
        }
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ signIn: null }).send(
          Toast.Owner,
          toast(m(msg`Signed in to ${{ server }}`), "success"),
        );
      },
      ClosedSignIn: ($) => $.evolve({ signIn: null }),
      PressedOpenSignInPage: ($) =>
        $.model.signIn?.url ? $.run(OpenPage.make({ url: $.model.signIn.url })) : $.model,
      PressedCopySignInLink: ($) =>
        $.model.signIn?.url ? $.run(CopyLink.make({ url: $.model.signIn.url })) : $.model,
      PressedSignOut: ($, { server, projectId }) =>
        $.model.signingOut !== null
          ? $.model
          : $.evolve({ signingOut: { server, projectId } }).run(
              SignOutServer.make({ name: server, projectId }).pipe(
                Command.match({
                  onSuccess: () => ToolsSettingsMessage.CompletedSignOut({ server, error: null }),
                  onFailure: (error) =>
                    ToolsSettingsMessage.CompletedSignOut({ server, error: errorText(error) }),
                }),
              ),
            ),
      CompletedSignOut: ($, { server, error }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ signingOut: null }).send(
          Toast.Owner,
          error === null
            ? toast(m(msg`Signed out of ${{ server }}`), "success")
            : toast(m(msg`Couldn't sign out of ${{ server }}`), "error", error),
        );
      },
      ToggledToolApprovals: ($) => $.evolve({ toolApprovalsOpen: (open) => !open }),
      PressedRevokeToolApprovals: ($, { approvals }) =>
        $.run(
          RevokeToolApprovals.make({ approvals }).pipe(
            Command.match({
              onSuccess: () => Component.noop,
              onFailure: (error) =>
                ToolsSettingsMessage.FailedRevokeToolApprovals({ message: errorText(error) }),
            }),
          ),
        ),
      FailedRevokeToolApprovals: ($, { message }) => $.send(Toast.Owner, toast(message, "error")),
      PressedRecheck: ($) => $.run(Recheck.make({})),
      PressedRetryAgents: ($) => $.run(RereadAgents.make({})),
      PressedTurnOnAgentServer: ($, { server }) =>
        $.run(
          TurnOnAgentServer.make({ name: server }).pipe(
            Command.match({
              onSuccess: () =>
                ToolsSettingsMessage.CompletedTurnOnAgentServer({ server, error: null }),
              onFailure: (error) =>
                ToolsSettingsMessage.CompletedTurnOnAgentServer({
                  server,
                  error: errorText(error),
                }),
            }),
          ),
        ),
      PressedTurnOnServer: ($, { server }) => {
        const settings = Option.getOrNull(AsyncResult.value($.queries.settings));
        const config = settings === null ? undefined : configOfName(settings.configs, server);
        if (config === undefined) return $.model;
        return $.run(
          SaveServer.make({
            name: server,
            config: { ...config, enabled: true },
            signOutFirst: false,
          }).pipe(
            Command.match({
              onSuccess: () =>
                ToolsSettingsMessage.CompletedTurnOnAgentServer({ server, error: null }),
              onFailure: (error) =>
                ToolsSettingsMessage.CompletedTurnOnAgentServer({
                  server,
                  error: errorText(error),
                }),
            }),
          ),
        );
      },
      ToggledServerEager: ($, { server, eager }) =>
        $.run(
          SetServerEager.make({ name: server, eager }).pipe(
            Command.match({
              onSuccess: () => ToolsSettingsMessage.CompletedServerEager({ server, error: null }),
              onFailure: (error) =>
                ToolsSettingsMessage.CompletedServerEager({ server, error: errorText(error) }),
            }),
          ),
        ),
      CompletedServerEager: ($, { server, error }) =>
        error === null
          ? $.model
          : $.send(
              Toast.Owner,
              toast(
                messagesFor($.reads.i18n.locale)(msg`Couldn't change how ${{ server }} starts`),
                "error",
                error,
              ),
            ),
      CompletedTurnOnAgentServer: ($, { server, error }) =>
        error === null
          ? $.model
          : $.send(
              Toast.Owner,
              toast(
                messagesFor($.reads.i18n.locale)(msg`Couldn't turn ${{ server }} back on`),
                "error",
                error,
              ),
            ),
      PressedRemove: ($, { server, source }) =>
        $.evolve({ removing: { server, source, busy: false } }),
      PressedEdit: ($, { server }) => {
        const settings = Option.getOrNull(AsyncResult.value($.queries.settings));
        const config = settings === null ? undefined : configOfName(settings.configs, server);
        if (config === undefined) return $.model;
        return $.evolve({
          form: {
            kind: "edit",
            name: server,
            previous: config,
            dropped: [],
            draft: draftOf(server, config.transport),
            attempted: false,
            saving: false,
            failure: null,
            removed: false,
          },
        });
      },
      ClosedRemove: ($) => ($.model.removing?.busy ? $.model : $.evolve({ removing: null })),
      ConfirmedRemove: ($) => {
        const removing = $.model.removing;
        if (removing === null || removing.busy) return $.model;
        const { server, source } = removing;
        return $.evolve({ removing: { server, source, busy: true } }).run(
          RemoveServer.make({ name: server, source }).pipe(
            Command.match({
              onSuccess: () => ToolsSettingsMessage.CompletedRemove({ server, error: null }),
              onFailure: (error) =>
                ToolsSettingsMessage.CompletedRemove({ server, error: errorText(error) }),
            }),
          ),
        );
      },
      CompletedRemove: ($, { server, error }) => {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ removing: null }).send(
          Toast.Owner,
          error === null
            ? toast(m(msg`Removed ${{ server }}`), "success")
            : toast(m(msg`Couldn't remove ${{ server }}`), "error", error),
        );
      },
      OpenedAgentFilter: ($) => $.evolve({ agentFilterOpen: true }),
      ClosedAgentFilter: ($) => $.evolve({ agentFilterOpen: false }),
      PickedAgentFilter: ($, { value }) => $.evolve({ agentFilter: value, agentFilterOpen: false }),
      PressedOpenFailureThread: ($, { environmentId, threadId }) =>
        $.run(
          Router.push(
            AppRoute,
            AppRoute.EnvironmentThread({ params: { environmentId, threadId }, search: {} }),
          ).pipe(Command.asNoop),
        ),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const grants = Option.getOrNull(AsyncResult.value(h.queries.grants));
      // Changing servers and reading other agents' configs both need the providers permission.
      const canManage = grantsScope(grants, AuthProvidersManageScope);
      const settings = Option.getOrNull(AsyncResult.value(h.queries.settings));
      const projectScoped = projectScopeMembers(h.props).length > 0;
      const canWriteSettings = grantsScope(grants, AuthSettingsWriteScope);
      const canChange = canManage && canWriteSettings && settings !== null;
      // The environment's servers are environment-wide, like the other settings a project can't change.
      const canEdit = canChange && !projectScoped;
      const writeDisabledReason =
        canManage && !canWriteSettings
          ? m(
              msg(
                "This connection lacks permission to change settings on the selected environment.",
              ),
            )
          : undefined;
      const editDisabledReason =
        writeDisabledReason ??
        (canManage && projectScoped
          ? m(
              msg(
                "These servers apply to the whole environment. Select All projects to change them.",
              ),
            )
          : undefined);
      const configs = settings?.configs ?? {};
      const managed =
        settings?.managedBy === null || settings === null
          ? undefined
          : m(msg`Managed by ${{ organization: settings.managedBy }}.`);
      const addLocked = settings?.addLocked === true;
      const addReason = addLocked ? managed : editDisabledReason;
      const noticeOf = (reason: string | undefined) =>
        reason === undefined
          ? null
          : h.p
              .class("px-4 py-2 text-xs text-muted-foreground first:rounded-t-xl")
              .children(reason);
      const notice = noticeOf(editDisabledReason);
      /** Whose servers a table lists: the environment's, or one project's own. */
      interface ServerRowsScope {
        readonly project: { readonly id: ProjectId; readonly workspaceRoot: string } | null;
        readonly configs: Readonly<Record<string, McpServerConfig>>;
        readonly canEdit: boolean;
        readonly reason: string | undefined;
        readonly notice: typeof notice;
      }
      const environmentRows: ServerRowsScope = {
        project: null,
        configs,
        canEdit,
        reason: editDisabledReason,
        notice,
      };
      const config = Option.getOrNull(AsyncResult.value(h.queries.config));
      // An administrator's policy keeps the agents' servers that are off as they are.
      const switchLocked = isManagedSettingPath(config?.managedPolicy, "disabledAgentMcpServers");
      // apps/web's ServerStartup: a Claude command server starts on first use unless set here.
      const serverStartup = (
        name: string,
        server: Parameters<typeof mcpServerStartup>[3],
        disabled: boolean,
      ) => {
        const startup = mcpServerStartup(
          config?.settings ?? null,
          config?.managedPolicy,
          name,
          server,
        );
        return startup === null
          ? null
          : h.label
              .key(`startup:${name}`)
              .class("mt-1 flex w-fit items-center gap-2 text-xs text-muted-foreground")
              .children(
                Switch(h, {
                  size: "sm",
                  checked: startup.value,
                  disabled: disabled || startup.disabled,
                  onCheckedChange: (eager) =>
                    ToolsSettingsMessage.ToggledServerEager({ server: name, eager }),
                }),
                m(msg("Start with every Claude session")),
              );
      };
      const scopeMembers = projectScopeMembers(h.props);
      const failures = canManage
        ? scopedMcpFailures(mcpStartupFailureRows(config), projectScoped ? scopeMembers : null)
        : [];
      // apps/web's checkout labels: a project's name, or its folder when it has several here.
      const own = h.props.environmentId;
      const checkoutOf = (projectId: ProjectId) => {
        const project = h.props.projects.find(
          (candidate) => candidate.id === projectId && candidate.environmentId === own,
        );
        if (project === undefined) return undefined;
        const siblings = h.props.projects.filter(
          (candidate) =>
            candidate.environmentId === own &&
            scopeProjectKey(candidate) === scopeProjectKey(project),
        );
        return {
          label: siblings.length > 1 ? project.workspaceRoot : project.title,
          workspaceRoot: project.workspaceRoot,
        };
      };
      /** The environment's servers, or with `project` that project's own, as apps/web's McpServerRows. */
      const serverRows = (value: McpGatewayServers, waiting: boolean, rows: ServerRowsScope) => {
        const project = rows.project;
        const projectId = project?.id ?? null;
        const offImpact = gatewayOffImpact(value.enabled, value.servers);
        const { groups, showGroupHeaders } = groupMcpServers(value.servers);
        const hasTopBanner = offImpact !== null || rows.notice !== null;
        const row = (server: McpGatewayServer, divided: boolean, topRounded: boolean) => {
          const config = configOfName(rows.configs, server.name);
          const locked = settings?.locked.includes(server.name) === true;
          const lockedReason = locked ? managed : undefined;
          const note = mcpServerNote(server, config);
          const key = `${projectId ?? ""}:${server.name}`;
          const signingOut =
            model.signingOut?.server === server.name && model.signingOut.projectId === projectId;
          const signInControl =
            server.signIn === "signed-in"
              ? Button(h, {
                  variant: "outline",
                  size: "sm",
                  disabled: signingOut,
                  onPress: ToolsSettingsMessage.PressedSignOut({ server: server.name, projectId }),
                })
                  .attr("aria-busy", signingOut ? "true" : undefined)
                  .attr("aria-label", m(msg`Sign out of ${{ server: server.name }}`))
                  .children(signingOut ? m(msg("Signing out…")) : m(msg("Sign out")))
              : classifyMcpServerGroup(server) === "needs-sign-in"
                ? Button(h, {
                    variant: offersSignIn(server) ? "default" : "outline",
                    size: "sm",
                    disabled: !offersSignIn(server),
                    onPress: ToolsSettingsMessage.PressedSignIn({ server: server.name, projectId }),
                  })
                    .attr("aria-label", m(msg`Sign in to ${{ server: server.name }}`))
                    .children(m(msg("Sign in")))
                : note?.kind === "unreachable"
                  ? Button(h, {
                      variant: "outline",
                      size: "sm",
                      disabled: waiting,
                      onPress: ToolsSettingsMessage.PressedRecheck(),
                    })
                      .attr("aria-busy", waiting ? "true" : undefined)
                      .attr("aria-label", m(msg`Check ${{ server: server.name }} again`))
                      .children(waiting ? m(msg("Checking…")) : m(msg("Check again")))
                  : null;
          const menuReason = lockedReason ?? rows.reason;
          // apps/web: Edit and Remove sit on the row, not behind a menu.
          const menu =
            config === undefined
              ? h.span.attr("aria-hidden", "true").class("inline-block size-8 shrink-0 sm:size-7")
              : h.span.class("inline-flex items-center gap-1").children(
                  project === null &&
                    config.enabled === false &&
                    EditControl(
                      h,
                      `turn-on-reason:${key}`,
                      menuReason,
                      Button(h, {
                        variant: "outline",
                        size: "sm",
                        disabled: !rows.canEdit || locked,
                        focusableWhenDisabled: menuReason !== undefined,
                        onPress: ToolsSettingsMessage.PressedTurnOnServer({ server: server.name }),
                      })
                        .attr(
                          "aria-label",
                          m(msg`Turn ${{ server: server.name }} back on for agents in T3 Code`),
                        )
                        .children(
                          m(msg({ context: "lets agents load an MCP server again" })`Turn on`),
                        ),
                    ),
                  project === null &&
                    EditControl(
                      h,
                      `edit-reason:${key}`,
                      menuReason,
                      Button(h, {
                        variant: "ghost",
                        size: "icon-sm",
                        disabled: !rows.canEdit || locked,
                        focusableWhenDisabled: menuReason !== undefined,
                        onPress: ToolsSettingsMessage.PressedEdit({ server: server.name }),
                      })
                        .attr("aria-label", m(msg`Edit ${{ server: server.name }}`))
                        .children(LucideIcon(h, Pencil, { size: 16 })),
                    ),
                  EditControl(
                    h,
                    `remove-reason:${key}`,
                    menuReason,
                    RemoveButton(
                      h,
                      m,
                      server.name,
                      {
                        kind: "config",
                        http: config.transport.type === "http",
                        projectId,
                        projectLabel: project?.workspaceRoot ?? null,
                      },
                      !rows.canEdit || locked,
                      menuReason !== undefined,
                      true,
                    ),
                  ),
                );
          return h.div
            .key(`server:${key}`)
            .class(
              ROW,
              canManage ? "grid-cols-[minmax(0,1fr)_auto] gap-x-3" : "grid-cols-1",
              SUBGRID_ROW,
              divided ? "border-t border-border/50" : "",
              topRounded ? "@max-[42rem]/tools-table:rounded-t-xl" : "",
            )
            .children(
              h.div.class("min-w-0").children(
                h.div.class("flex min-w-0 items-center gap-2").children(
                  ServerTitle(
                    h,
                    server.name,
                    server.name,
                    server.icon,
                    config?.transport.type === "stdio",
                    server.unavailable === "turned-off",
                  ),
                  lockedReason === undefined
                    ? null
                    : TipText(h, {
                        key: `locked:${key}`,
                        label: lockedReason,
                        focusable: true,
                        class: "inline-flex shrink-0 items-center text-muted-foreground",
                        children: [
                          h.span
                            .attr("role", "img")
                            .attr("aria-label", lockedReason)
                            .class("inline-flex")
                            .children(LucideIcon(h, Building, { size: 14 })),
                        ],
                      }),
                  note === null
                    ? null
                    : h.span
                        .class("inline-flex shrink-0 @min-[42rem]/tools-table:hidden")
                        .children(NoteBadge(h, `note-narrow:${key}`, note, project !== null, m)),
                ),
                canManage && project === null
                  ? serverStartup(server.name, config, !rows.canEdit || locked)
                  : null,
              ),
              h.div
                .class(
                  "col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1",
                  note === null ? "@min-[42rem]/tools-table:col-span-2" : "",
                )
                .children(AddressText(h, key, server.summary)),
              note === null
                ? null
                : h.div
                    .class("hidden min-w-0 @min-[42rem]/tools-table:block")
                    .children(NoteBadge(h, `note:${key}`, note, project !== null, m)),
              canManage
                ? h.div
                    .class(
                      "col-start-2 row-span-2 row-start-1 flex items-center justify-end gap-1.5 @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1",
                    )
                    .children(signInControl, menu)
                : null,
            );
        };
        return [
          offImpact === null ? null : GatewayOffRow(h, offImpact, m),
          rows.notice,
          h.div.class("@container/tools-table").children(
            h.div.class(canManage ? TOOLS_GRID_ACTIONS : TOOLS_GRID_READONLY).children(
              ColumnHeader(
                h,
                [
                  m(msg({ context: "table column heading for MCP server name" })`Server`),
                  m(
                    msg({
                      context: "table column heading for MCP server URL or command",
                    })`Address or command`,
                  ),
                  "",
                  ...(canManage ? [""] : []),
                ],
                !hasTopBanner,
              ),
              ...groups.flatMap(({ group, servers }, groupIndex) => [
                showGroupHeaders
                  ? h.h3
                      .key(`group:${group}`)
                      .class(
                        "px-4 pt-2.5 pb-1 text-xs font-medium text-muted-foreground @min-[42rem]/tools-table:col-span-full",
                        groupIndex > 0 ? "border-t border-border/50" : "",
                      )
                      .children(groupLabel(group, m))
                  : null,
                ...servers.map((server, rowIndex) =>
                  row(
                    server,
                    rowIndex > 0 || (!showGroupHeaders && groupIndex > 0),
                    !hasTopBanner && !showGroupHeaders && groupIndex === 0 && rowIndex === 0,
                  ),
                ),
              ]),
            ),
          ),
        ];
      };
      const savedOverrides = config?.settings.projectSettingsOverrides;
      // The selected project on this environment: one entry, or one per checkout it has here.
      const scopedProjects = projectScopeMembers(h.props).flatMap((projectId) => {
        const project = h.props.projects.find(
          (candidate) =>
            candidate.id === projectId && candidate.environmentId === h.props.environmentId,
        );
        return project === undefined
          ? []
          : [{ id: projectId, workspaceRoot: project.workspaceRoot }];
      });
      const projectLists = Option.getOrNull(AsyncResult.value(h.queries.projectGateway)) ?? [];
      const projectSections = scopedProjects.map((project, index) => {
        const own = projectMcpServerConfigs(savedOverrides?.[project.id]?.mcpServers);
        // An older server ignores the project and lists the environment's, shown below anyway.
        const listed = projectLists[index];
        if (
          Object.keys(own).length === 0 ||
          listed === undefined ||
          listed.projectId !== project.id ||
          listed.servers.length === 0
        ) {
          return null;
        }
        return Settings.Section(h, {
          id: `project-mcp-servers-${project.id}`,
          title: m(msg("This project's servers")),
          description: h.span.children(
            m(msg("Only agents working in this project get these.")),
            scopedProjects.length > 1 &&
              h.span.class("block truncate font-mono text-xs").children(project.workspaceRoot),
          ),
          children: serverRows(listed, false, {
            project,
            configs: own,
            canEdit: canChange,
            reason: writeDisabledReason,
            notice: noticeOf(writeDisabledReason),
          }),
        });
      });
      // apps/web's T3 Code tools: "Always allow in this project" answers, under the scope's projects.
      const toolApprovals =
        config?.settings.codexMcpToolApprovals.filter(
          ({ projectId }) => !projectScoped || scopeMembers.includes(projectId),
        ) ?? [];
      const toolApprovalsSection =
        toolApprovals.length > 0 &&
        FoldedCard(h, {
          id: "remembered-tool-approvals",
          title: m(T3_TOOLS_TITLE),
          summary: m(alwaysAllowedCount(toolApprovals.length)),
          open: model.toolApprovalsOpen,
          onToggle: ToolsSettingsMessage.ToggledToolApprovals(),
          children: [
            ...toolApprovals.map((approval) => {
              const provider =
                config?.settings.providerInstances[approval.instanceId]?.displayName ??
                (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
              const detail = [
                checkoutOf(approval.projectId)?.label ?? approval.projectId,
                provider,
              ].join(" · ");
              return h.div.key(codexMcpToolApprovalKey(approval)).children(
                Settings.Row(h, {
                  title: approval.tool,
                  description: detail,
                  control: Button(h, {
                    size: "sm",
                    variant: "outline",
                    disabled: !canWriteSettings,
                    onPress: ToolsSettingsMessage.PressedRevokeToolApprovals({
                      approvals: [approval],
                    }),
                  })
                    .attr(
                      "aria-label",
                      `${m(msg`Revoke approval for ${{ tool: approval.tool }}`)} · ${detail}`,
                    )
                    .children(m(msg("Revoke"))),
                }),
              );
            }),
            h.div
              .key("reset-all")
              .class("flex justify-end px-3 py-2 sm:px-4")
              .children(
                Button(h, {
                  size: "sm",
                  variant: "ghost",
                  disabled: !canWriteSettings,
                  onPress: ToolsSettingsMessage.PressedRevokeToolApprovals({
                    approvals: toolApprovals,
                  }),
                }).children(m(msg("Reset all"))),
              ),
          ],
        });
      return Settings.Page(h).children(
        failures.length > 0 &&
          Settings.Section(h, {
            id: "mcp-failures",
            title: m(msg("Needs attention")),
            children: failures.map((failure) => {
              const checkout =
                failure.projectId === null ? undefined : checkoutOf(failure.projectId);
              const source =
                config === null
                  ? null
                  : mcpFailureRemoveSource(
                      failure,
                      config.settings,
                      checkout?.workspaceRoot ?? null,
                    );
              const locked = isManagedSettingPath(
                config?.managedPolicy,
                mcpFailureSettingPath(failure),
              )
                ? managed
                : undefined;
              const removeReason =
                locked ??
                (failure.definedBy === "project" && canWriteSettings
                  ? undefined
                  : editDisabledReason);
              const removeDisabled =
                locked !== undefined ||
                (failure.definedBy === "project" ? !canWriteSettings : !canEdit);
              return Settings.Row(h, {
                title: h.span
                  .class("flex min-w-0 flex-wrap items-center gap-x-2")
                  .children(
                    h.span
                      .class("flex min-w-0 items-center gap-2")
                      .children(
                        h.span
                          .attr("aria-hidden", "true")
                          .class("size-2 shrink-0 rounded-full bg-warning"),
                        h.span.class("min-w-0 break-all").children(failure.name),
                      ),
                    failure.projectId !== null &&
                      h.span
                        .class("min-w-0 break-all text-xs text-muted-foreground")
                        .children(checkout?.label ?? failure.projectId),
                  ),
                description: failure.signIn
                  ? h.span.class("flex flex-wrap gap-x-2").children(
                      m(msg`${{ provider: failure.provider }} needs a sign-in`),
                      h.props.environmentId !== null &&
                        InlineButton(h, {
                          onPress: ToolsSettingsMessage.PressedOpenFailureThread({
                            environmentId: h.props.environmentId,
                            threadId: failure.signIn.threadId,
                          }),
                        }).children(m(msg("Open thread"))),
                    )
                  : m(msg`Failed to start in ${{ provider: failure.provider }}`),
                controls: [
                  failure.signIn &&
                    McpSignIn(h, {
                      key: `mcp-failure-sign-in:${failure.key}`,
                      props: {
                        server: failure.name,
                        threadId: failure.signIn.threadId,
                        providerThreadId: failure.signIn.providerThreadId,
                        noticeAt: 0,
                        requested: false,
                        ...(h.props.environmentId === null
                          ? {}
                          : { environmentId: h.props.environmentId }),
                        readOnly: false,
                        dismissable: false,
                      },
                    }),
                  source !== null &&
                    EditControl(
                      h,
                      `remove-failure:${failure.key}`,
                      removeReason,
                      RemoveButton(
                        h,
                        m,
                        failure.name,
                        source,
                        removeDisabled,
                        removeReason !== undefined,
                        false,
                      ),
                    ),
                ],
              }).key(failure.key);
            }),
          }),
        ...projectSections,
        Settings.Section(h, {
          id: "mcp-servers",
          title: m(msg("MCP servers")),
          headerAction: canManage
            ? EditControl(
                h,
                "add-server",
                addReason,
                Button(h, {
                  size: "sm",
                  variant: "outline",
                  disabled: !canEdit || addLocked,
                  focusableWhenDisabled: addReason !== undefined,
                  onPress: ToolsSettingsMessage.PressedAddServer(),
                }).children(LucideIcon(h, Plus, { size: 14 }), m(msg("Add server"))),
              )
            : null,
          children: AsyncResult.match(h.queries.gateway, {
            onInitial: () => [
              notice,
              Settings.Row(h, { title: LoadingTitle(h, m(msg("Checking your MCP servers…")), m) })
                .attr("role", "status")
                .attr("aria-live", "polite")
                .attr("aria-busy", "true"),
            ],
            onFailure: (failure) => [
              notice,
              Settings.Row(h, {
                title: m(msg("Couldn't check your MCP servers")),
                description: h.span.attr("role", "alert").children(
                  Option.match(AsyncResult.error(failure), {
                    onNone: () => "",
                    onSome: errorText,
                  }),
                ),
                control: Button(h, {
                  variant: "outline",
                  size: "sm",
                  onPress: ToolsSettingsMessage.PressedRecheck(),
                }).children(m(msg("Try again"))),
              }),
            ],
            onSuccess: (result) => {
              const { value } = result;
              if (value.servers.length === 0) {
                return [
                  notice,
                  Settings.Row(h, {
                    title: m(msg("No MCP servers")),
                    description: canManage
                      ? m(msg("Add one here, or from the servers your agents use below."))
                      : m(msg("No MCP servers configured on this environment.")),
                  }),
                ];
              }
              return serverRows(value, result.waiting, environmentRows);
            },
          }),
        }),
        canManage
          ? AgentServersSection(
              h,
              h.queries.agents,
              { value: model.agentFilter, open: model.agentFilterOpen },
              configs,
              canEdit && !addLocked,
              addReason,
              {
                settings: config?.settings ?? null,
                canSwitch: canWriteSettings && settings !== null && !projectScoped && !switchLocked,
                reason: switchLocked ? managed : editDisabledReason,
              },
              serverStartup,
              m,
            )
          : null,
        toolApprovalsSection,
        model.form === null || !canEdit ? null : FormDialog(h, model.form, configs, m),
        model.signIn === null ? null : SignInDialog(h, model.signIn, m),
        model.removing === null
          ? null
          : RemoveDialog(h, model.removing.server, model.removing.source, model.removing.busy, m),
      );
    },
  })
  .pipe(
    Component.provide([
      GetMcpServerSettings.layer,
      GetMcpGatewayServers.layer,
      GetProjectMcpGatewayServers.layer,
      GetAgentMcpServers.layer,
      GetSessionGrants.layer,
      SaveServer.layer,
      RemoveServer.layer,
      TurnOnAgentServer.layer,
      SetServerEager.layer,
      SignOutServer.layer,
      StartSignIn.layer,
      CompleteSignIn.layer,
      CheckSignInNext.layer,
      RevokeToolApprovals.layer,
      LiveServerConfig.layer,
    ]),
  );

function signInStart(server: string, projectId: ProjectId | null) {
  return StartSignIn.make({ name: server, projectId }).pipe(
    Command.match({
      onSuccess: (url) => ToolsSettingsMessage.StartedSignIn({ server, url }),
      onFailure: (error) =>
        ToolsSettingsMessage.FailedSignIn({ server, message: errorText(error) }),
    }),
  );
}

/** Servers the environment's agents load from their own configs, ready to add. */
const AgentServersSection = (
  h: H,
  agents: AsyncResult.AsyncResult<AgentMcpServers, SettingsAgentsApi.SettingsAgentsError>,
  filter: { readonly value: string; readonly open: boolean },
  configs: McpServerSettings["configs"],
  canAdd: boolean,
  addLockedReason: string | undefined,
  /** The agents' own servers T3 turned off, and whether this connection can turn them back on. */
  off: {
    readonly settings: Pick<
      ServerSettings,
      "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
    > | null;
    readonly canSwitch: boolean;
    readonly reason: string | undefined;
  },
  /** apps/web's ServerStartup switch for a server not yet added to T3 Code. */
  startup: (name: string, server: AgentMcpServer, disabled: boolean) => View.Input<Msg>,
  m: M,
) => {
  const isOff = (name: string) => off.settings !== null && isAgentMcpServerOff(off.settings, name);
  // The dimmed row and "Turn on" carry the off state; status text would widen the action column.
  const turnOn = (name: string, key: string) =>
    EditControl(
      h,
      `turn-on-reason:${key}`,
      off.reason,
      Button(h, {
        size: "sm",
        variant: "outline",
        disabled: !off.canSwitch,
        focusableWhenDisabled: off.reason !== undefined,
        onPress: ToolsSettingsMessage.PressedTurnOnAgentServer({ server: name }),
      })
        .attr("aria-label", m(msg`Turn ${{ server: name }} back on for agents in T3 Code`))
        .children(m(msg({ context: "lets agents load an MCP server again" })`Turn on`)),
    );
  const section = (children: View.Children<Msg, never>, headerAction: View.Input<Msg>) =>
    Settings.Section(h, {
      id: "agent-mcp-servers",
      title: m(msg("Found in your agents")),
      description: m(
        msg(
          "Servers from your agents' own configs. Adding one copies it to T3 Code without changing their files.",
        ),
      ),
      headerAction,
      children,
    });
  if (!AsyncResult.isSuccess(agents)) {
    return section(
      [
        AsyncResult.isFailure(agents)
          ? Settings.Row(h, {
              title: m(msg("Couldn't read your agents' configs")),
              description: h.span.attr("role", "alert").children(
                Option.match(AsyncResult.error(agents), {
                  onNone: () => "",
                  onSome: errorText,
                }),
              ),
              control: Button(h, {
                variant: "outline",
                size: "sm",
                onPress: ToolsSettingsMessage.PressedRetryAgents(),
              }).children(m(msg("Try again"))),
            })
          : Settings.Row(h, { title: LoadingTitle(h, m(msg("Reading your agents' configs…")), m) })
              .attr("role", "status")
              .attr("aria-live", "polite")
              .attr("aria-busy", "true"),
      ],
      null,
    );
  }
  const found = agents.value.servers;
  const agentList = agentsOf(found.flatMap((server) => server.sources));
  const shown = agentList.some((source) => source.driver === filter.value)
    ? filter.value
    : ALL_AGENTS;
  const servers = sortAgentMcpServers(
    found.filter(
      (server) => shown === ALL_AGENTS || server.sources.some((source) => source.driver === shown),
    ),
    configs,
  );
  // A disabled server may come from a file T3 doesn't read, such as a plugin's.
  const foundNames = new Set(found.map((server) => server.name));
  const unlisted =
    shown === ALL_AGENTS
      ? (off.settings?.disabledAgentMcpServers ?? []).filter(
          (name) => isOff(name) && !foundNames.has(name),
        )
      : [];
  if (servers.length === 0 && unlisted.length === 0) {
    return section(
      [
        Settings.Row(h, {
          title: m(msg("No MCP servers found")),
          description: m(
            msg(
              "None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.",
            ),
          ),
        }),
      ],
      null,
    );
  }
  const allAgents = m(msg("All agents"));
  const picked = agentList.find((source) => source.driver === shown);
  const filterControl =
    agentList.length < 2
      ? null
      : Select.Root(h, {
          key: "agent-mcp-filter",
          props: {
            open: filter.open,
            items: [
              { value: ALL_AGENTS, label: allAgents },
              ...agentList.map((source) => ({ value: source.driver, label: source.agent })),
            ],
            value: shown,
            alignItemWithTrigger: false,
          },
          onEmit: Select.events(h, {
            onOpen: () => ToolsSettingsMessage.OpenedAgentFilter(),
            onClose: () => ToolsSettingsMessage.ClosedAgentFilter(),
            onPick: (value) => ToolsSettingsMessage.PickedAgentFilter({ value }),
          }),
          view: (select) =>
            h.div.class("contents").children(
              Select.Trigger(h, select, {
                size: "sm",
                icon:
                  picked === undefined
                    ? null
                    : ProviderIcon(h, {
                        driver: picked.driver,
                        displayName: picked.agent,
                        size: 14,
                      }),
              }).attr("aria-label", m(msg("Show servers from"))),
              Select.Content(h, select, {
                children: [
                  Select.Item(h, select, { value: ALL_AGENTS, label: allAgents }).key(ALL_AGENTS),
                  ...agentList.map((source) =>
                    Select.Item(h, select, {
                      value: source.driver,
                      label: source.agent,
                      icon: ProviderIcon(h, {
                        driver: source.driver,
                        displayName: source.agent,
                        size: 14,
                      }),
                    }).key(source.driver),
                  ),
                ],
              }),
            ),
        });
  const rows = servers.map((server, index) => {
    const added = isAgentMcpServerInT3(server, configs);
    const unsupported = server.transport === undefined;
    const serverOff = isOff(server.name);
    const quiet = added || unsupported || serverOff;
    const key = agentServerKey(server);
    return h.div
      .key(key)
      .class(
        ROW,
        "grid-cols-[minmax(0,1fr)_auto] gap-x-3",
        SUBGRID_ROW,
        index > 0 ? "border-t border-border/50" : "@max-[42rem]/tools-table:rounded-t-xl",
      )
      .children(
        h.div
          .class("min-w-0")
          .children(
            ServerTitle(
              h,
              key,
              server.name,
              server.icon,
              server.transport?.type === "stdio",
              quiet,
            ),
            added ? null : startup(server.name, server, !off.canSwitch),
          ),
        h.div
          .class(
            "col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1",
          )
          .children(
            server.transport !== undefined
              ? AddressText(h, key, mcpServerTransportSummary(server.transport))
              : server.unsupported === "sse"
                ? h.span
                    .class("block truncate text-xs leading-5 text-muted-foreground")
                    .children(m(msg("SSE transport")))
                : null,
          ),
        h.div
          .class(
            "col-start-1 row-start-3 min-w-0 @min-[42rem]/tools-table:col-start-3 @min-[42rem]/tools-table:row-start-1",
          )
          .children(
            TipText(h, {
              key: `from:${key}`,
              label: formatAgentSourcesDetail(server.sources),
              focusable: true,
              popupClass: "whitespace-pre-line",
              class:
                "inline-flex max-w-full items-center gap-1.5 text-xs leading-5 text-muted-foreground",
              children: [
                AgentIcons(h, server.sources, quiet),
                h.span.class("truncate").children(formatAgentSourcesCompact(server.sources)),
              ],
            }),
          ),
        h.div
          .class(
            "col-start-2 row-span-3 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1",
          )
          .children(
            serverOff
              ? turnOn(server.name, key)
              : added
                ? TipText(h, {
                    key: `added:${key}`,
                    label: m(msg("Already in T3 Code.")),
                    class: "inline-flex items-center gap-1 text-xs leading-5 text-muted-foreground",
                    children: [
                      h.span
                        .attr("aria-hidden", "true")
                        .class("inline-flex shrink-0")
                        .children(LucideIcon(h, Check, { size: 14 })),
                      m(msg({ context: "agent MCP server already added to T3 Code" })`Added`),
                    ],
                  })
                : unsupported
                  ? TipText(h, {
                      key: `unsupported:${key}`,
                      label: m(msg("Uses SSE, which T3 Code doesn't support.")),
                      focusable: true,
                      class:
                        "inline-flex items-center gap-1.5 text-xs leading-5 text-muted-foreground",
                      children: [
                        h.span
                          .attr("aria-hidden", "true")
                          .class("size-2 shrink-0 rounded-full bg-warning"),
                        m(
                          msg({
                            context: "agent MCP server uses unsupported transport",
                          })`Unsupported`,
                        ),
                      ],
                    })
                  : EditControl(
                      h,
                      `add-reason:${key}`,
                      addLockedReason,
                      Button(h, {
                        size: "sm",
                        variant: "outline",
                        disabled: !canAdd,
                        focusableWhenDisabled: addLockedReason !== undefined,
                        onPress: ToolsSettingsMessage.PressedImport({ server: server.name, key }),
                      })
                        .attr("aria-label", m(msg`Add ${{ server: server.name }} to T3 Code`))
                        .children(
                          m(msg({ context: "verb, adds an agent's MCP server to T3 Code" })`Add`),
                        ),
                    ),
          ),
      );
  });
  return section(
    [
      h.div.class("@container/tools-table").children(
        h.div.class(AGENT_GRID).children(
          ColumnHeader(
            h,
            [
              m(msg({ context: "table column heading for MCP server name" })`Server`),
              m(
                msg({
                  context: "table column heading for MCP server URL or command",
                })`Address or command`,
              ),
              m(
                msg({
                  context: "table column heading for which agents configure an MCP server",
                })`From`,
              ),
              "",
            ],
            true,
          ),
          ...rows,
          ...unlisted.map((name, index) =>
            h.div
              .key(`off:${name}`)
              .class(
                ROW,
                "grid-cols-[minmax(0,1fr)_auto] gap-x-3",
                SUBGRID_ROW,
                rows.length + index > 0
                  ? "border-t border-border/50"
                  : "@max-[42rem]/tools-table:rounded-t-xl",
              )
              .children(
                h.div
                  .class("min-w-0")
                  .children(ServerTitle(h, `off:${name}`, name, undefined, false, true)),
                h.div
                  .class(
                    "col-start-2 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4",
                  )
                  .children(turnOn(name, `off:${name}`)),
              ),
          ),
        ),
      ),
    ],
    filterControl,
  );
};
