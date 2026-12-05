import { Command, Component, UiSchema, type View } from "effect/ui";
import { Html } from "effect/ui/html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  McpServerConfig,
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServers,
  type AgentMcpServerSource,
  type McpGatewayServer,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { Ellipsis, Globe, Plus, Terminal, X } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import {
  GetAgentMcpServers,
  GetMcpGatewayServers,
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
  Input,
  LucideIcon,
  Menu,
  SegmentedControl,
  Select,
  Settings,
  Spinner,
  Textarea,
  Toast,
} from "../../ui/index.ts";
import { ProviderIcon } from "../composer/providerIcons.ts";
import { CopyLink, OpenPage } from "../thread/McpSignIn.ts";
import { ENVIRONMENT_WIDE_NOTE, projectScopeMembers } from "./DataProjectScope.ts";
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
  draft: McpServerDraft,
  attempted: Schema.Boolean,
  saving: Schema.Boolean,
  failure: Schema.NullOr(Schema.String),
});
type Form = typeof Form.Type;

const SignIn = Schema.Struct({
  server: Schema.String,
  phase: Schema.Literals(["starting", "ready", "finishing", "failed"]),
  url: Schema.NullOr(Schema.String),
  message: Schema.String,
  callbackUrl: Schema.String,
});

const ToolsSettingsMessage = UiSchema.TaggedEnum({
  PressedAddServer: {},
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
  CheckedSignInNext: { server: Schema.NullOr(Schema.String) },
  PressedSignIn: { server: Schema.String },
  StartedSignIn: { server: Schema.String, url: Schema.String },
  FailedSignIn: { server: Schema.String, message: Schema.String },
  ChangedCallbackUrl: { value: Schema.String },
  SubmittedCallbackUrl: {},
  FinishedSignIn: { server: Schema.String },
  ClosedSignIn: {},
  PressedOpenSignInPage: {},
  PressedCopySignInLink: {},
  PressedSignOut: { server: Schema.String },
  CompletedSignOut: { server: Schema.String, error: Schema.NullOr(Schema.String) },
  PressedRecheck: {},
  PressedRetryAgents: {},
  OpenedRowMenu: { server: Schema.String },
  ClosedRowMenu: {},
  PickedRowMenu: { server: Schema.String, value: Schema.String },
  ClosedRemove: {},
  ConfirmedRemove: {},
  CompletedRemove: { server: Schema.String, error: Schema.NullOr(Schema.String) },
  OpenedAgentFilter: {},
  ClosedAgentFilter: {},
  PickedAgentFilter: { value: Schema.String },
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
  args: { name: Schema.String, signOutFirst: Schema.Boolean },
  success: Schema.Void,
  error: SettingsAgentsApi.SettingsAgentsError,
  mode: "queue",
  invalidates: () => [McpToolsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      // The sign-in goes first: a removed server's grant would outlive it, unreachable.
      return ({ name, signOutFirst }) =>
        Effect.andThen(
          signOutFirst ? api.mcpSignOut(name) : Effect.void,
          api.saveMcpServer(name, null),
        );
    }),
  );
}

class SignOutServer extends Command.Service<SignOutServer>()(
  "settings/ToolsSettings/SignOutServer",
  {
    args: { name: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ name }) => api.mcpSignOut(name);
    }),
  );
}

class StartSignIn extends Command.Service<StartSignIn>()("settings/ToolsSettings/StartSignIn", {
  args: { name: Schema.String },
  success: Schema.String,
  error: SettingsAgentsApi.SettingsAgentsError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ name }) => api.mcpSignInStart(name);
    }),
  );
}

class CompleteSignIn extends Command.Service<CompleteSignIn>()(
  "settings/ToolsSettings/CompleteSignIn",
  {
    args: { name: Schema.String, callbackUrl: Schema.String },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "switch",
    invalidates: () => [McpToolsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ name, callbackUrl }) => api.mcpSignInComplete(name, callbackUrl);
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

/**
 * Added when T3 has it at the same address under the agent's name, or the suffixed name an
 * import picks when that one is taken; another server sharing the name is offered.
 */
const inT3 = (server: AgentMcpServer, configs: McpServerSettings["configs"]) => {
  if (server.transport === undefined) return false;
  const base = suggestMcpServerName(server.name, new Set());
  const summary = mcpServerTransportSummary(server.transport);
  return Object.entries(configs).some(
    ([name, config]) =>
      (name === base ||
        (name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1)))) &&
      mcpServerTransportSummary(config.transport) === summary,
  );
};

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

/** A server's name with its icon: the one it advertises or its site's, else what kind it is. */
const ServerTitle = (h: H, name: string, icon: string | undefined, command: boolean) =>
  h.span
    .class("flex min-w-0 items-center gap-2")
    .children(
      icon === undefined
        ? h.span
            .class("inline-flex shrink-0 text-muted-foreground")
            .children(LucideIcon(h, command ? Terminal : Globe, { size: 16 }))
        : h.img.attr("src", icon).attr("alt", "").class("size-4 shrink-0 rounded-sm"),
      h.span.class("min-w-0 truncate").children(name),
    );

const AgentIcons = (h: H, sources: ReadonlyArray<AgentMcpServerSource>) =>
  h.span
    .attr("aria-hidden", "true")
    .class("inline-flex items-center gap-1")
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

function serverStatus(server: McpGatewayServer, config: McpServerConfig | undefined, m: M) {
  // Without an OAuth sign-in, the Labs switch changes nothing for the server.
  const unavailable =
    server.unavailable === "labs-off" &&
    (server.signIn === "no-sign-in" || server.signIn === "unreachable")
      ? undefined
      : server.unavailable;
  switch (unavailable) {
    case "turned-off":
      return server.signIn === "signed-in"
        ? m(msg("Turned off in settings. T3 Code still holds its sign-in."))
        : m(msg("Turned off in settings."));
    case "runs-locally":
      return m(msg("Runs on this machine; agents start it themselves."));
    case "insecure-address":
      return m(msg("Plain HTTP to another machine; T3 Code won't send it a sign-in."));
    case "labs-off":
      return server.signIn === "signed-in"
        ? m(msg("Signed in. Turn on Labs → MCP gateway for agents to use it."))
        : m(msg("Turn on Labs → MCP gateway to sign in here."));
    case undefined:
      switch (server.signIn) {
        case "signed-in":
          return m(msg("Signed in. Every agent reaches it through T3 Code."));
        case "signed-out":
          return m(msg("Signs in with OAuth. Sign in once and every agent can use it."));
        case "unreachable":
          return m(msg("Couldn't reach it to check for a sign-in."));
        case "no-sign-in":
          return config?.transport.type === "http" && config.transport.headers.length > 0
            ? m(msg("Uses the headers set here. Every agent gets it."))
            : m(msg("Needs no sign-in. Every agent gets it."));
      }
  }
}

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
                  h.div.class("flex items-center justify-between gap-2").children(
                    h.span
                      .class("text-sm font-medium")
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
            Button(h, { type: "submit", disabled: form.saving })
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
                  onPress: ToolsSettingsMessage.PressedSignIn({ server: signIn.server }),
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

const RemoveDialog = (h: H, server: McpGatewayServer, busy: boolean, m: M) =>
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
            Dialog.Title(h, dialog).children(m(msg`Remove ${{ server: server.name }}?`)),
            Dialog.Description(h, dialog).children(
              server.signIn === "signed-in"
                ? m(msg("Agents stop getting it from T3 Code, and T3 Code signs out of it."))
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
    signingOut: Schema.NullOr(Schema.String),
    /** The server whose Remove confirm is open, and whether its removal is running. */
    removing: Schema.NullOr(Schema.Struct({ server: Schema.String, busy: Schema.Boolean })),
    menu: Schema.NullOr(Schema.String),
    agentFilter: Schema.String,
    agentFilterOpen: Schema.Boolean,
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
  },
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      form: null,
      signIn: null,
      signingOut: null,
      removing: null,
      menu: null,
      agentFilter: ALL_AGENTS,
      agentFilterOpen: false,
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
            draft: draftOf(name, server.transport),
            attempted: false,
            saving: false,
            failure: null,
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
        if (draftProblem(form.draft, takenNames(form, settings.configs)) !== undefined) {
          return $.evolve({ form: attempted });
        }
        const name = form.draft.name.trim();
        const config = configOf(form.draft, form.previous ?? undefined);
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
              signIn: { server, phase: "starting", url: null, message: "", callbackUrl: "" },
            }).run(signInStart(server)),
      PressedSignIn: ($, { server }) =>
        $.evolve({
          signIn: { server, phase: "starting", url: null, message: "", callbackUrl: "" },
        }).run(signInStart(server)),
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
          CompleteSignIn.make({ name: server, callbackUrl }).pipe(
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
      PressedSignOut: ($, { server }) =>
        $.model.signingOut !== null
          ? $.model
          : $.evolve({ signingOut: server }).run(
              SignOutServer.make({ name: server }).pipe(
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
      PressedRecheck: ($) => $.run(Recheck.make({})),
      PressedRetryAgents: ($) => $.run(RereadAgents.make({})),
      OpenedRowMenu: ($, { server }) => $.evolve({ menu: server }),
      ClosedRowMenu: ($) => $.evolve({ menu: null }),
      PickedRowMenu: ($, { server, value }) => {
        const closed = $.evolve({ menu: null });
        if (value === "remove") return closed.evolve({ removing: { server, busy: false } });
        const settings = Option.getOrNull(AsyncResult.value($.queries.settings));
        const config = settings === null ? undefined : configOfName(settings.configs, server);
        if (value !== "edit" || config === undefined) return closed;
        return closed.evolve({
          form: {
            kind: "edit",
            name: server,
            previous: config,
            dropped: [],
            draft: draftOf(server, config.transport),
            attempted: false,
            saving: false,
            failure: null,
          },
        });
      },
      ClosedRemove: ($) => ($.model.removing?.busy ? $.model : $.evolve({ removing: null })),
      ConfirmedRemove: ($) => {
        const removing = $.model.removing;
        if (removing === null || removing.busy) return $.model;
        const settings = Option.getOrNull(AsyncResult.value($.queries.settings));
        const config =
          settings === null ? undefined : configOfName(settings.configs, removing.server);
        const { server } = removing;
        return $.evolve({ removing: { server, busy: true } }).run(
          // Any HTTP server, since another client may have signed it in after this list was read.
          RemoveServer.make({ name: server, signOutFirst: config?.transport.type === "http" }).pipe(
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
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const grants = Option.getOrNull(AsyncResult.value(h.queries.grants));
      // Changing servers and reading other agents' configs both need the providers permission.
      const canManage = grantsScope(grants, AuthProvidersManageScope);
      const settings = Option.getOrNull(AsyncResult.value(h.queries.settings));
      const projectScoped = projectScopeMembers(h.props).length > 0;
      // Servers are environment-wide, like the other settings a project scope can't change.
      const canEdit =
        canManage &&
        grantsScope(grants, AuthSettingsWriteScope) &&
        settings !== null &&
        !projectScoped;
      const configs = settings?.configs ?? {};
      const managed =
        settings?.managedBy === null || settings === null
          ? undefined
          : m(msg`Managed by ${{ organization: settings.managedBy }}.`);
      const addLocked = settings?.addLocked === true;
      return Settings.Page(h).children(
        Settings.Section(h, {
          id: "mcp-servers",
          title: m(msg("MCP servers")),
          headerAction: canManage
            ? Button(h, {
                size: "sm",
                variant: "outline",
                disabled: !canEdit || addLocked,
                onPress: ToolsSettingsMessage.PressedAddServer(),
              })
                .attr("title", addLocked ? managed : undefined)
                .children(LucideIcon(h, Plus, { size: 14 }), m(msg("Add server")))
            : null,
          children: [
            projectScoped
              ? h.p
                  .class("px-4 pt-3 text-xs text-muted-foreground")
                  .children(m(ENVIRONMENT_WIDE_NOTE))
              : null,
            ...AsyncResult.match(h.queries.gateway, {
              onInitial: () => [
                Settings.Row(h, { title: m(msg("Checking your MCP servers…")) })
                  .attr("role", "status")
                  .attr("aria-live", "polite")
                  .attr("aria-busy", "true"),
              ],
              onFailure: (failure) => [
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
              onSuccess: ({ value }) =>
                value.servers.length === 0
                  ? [
                      Settings.Row(h, {
                        title: m(msg("No MCP servers")),
                        description: m(
                          msg("Add one here, or from the servers your agents use below."),
                        ),
                      }),
                    ]
                  : value.servers.map((server) => {
                      const config = configOfName(configs, server.name);
                      const locked = settings?.locked.includes(server.name) === true;
                      const signInControl =
                        server.signIn === "signed-in"
                          ? Button(h, {
                              variant: "outline",
                              size: "sm",
                              disabled: model.signingOut === server.name,
                              onPress: ToolsSettingsMessage.PressedSignOut({ server: server.name }),
                            })
                              .attr(
                                "aria-busy",
                                model.signingOut === server.name ? "true" : undefined,
                              )
                              .attr("aria-label", m(msg`Sign out of ${{ server: server.name }}`))
                              .children(
                                model.signingOut === server.name
                                  ? m(msg("Signing out…"))
                                  : m(msg("Sign out")),
                              )
                          : offersSignIn(server)
                            ? Button(h, {
                                size: "sm",
                                onPress: ToolsSettingsMessage.PressedSignIn({
                                  server: server.name,
                                }),
                              })
                                .attr("aria-label", m(msg`Sign in to ${{ server: server.name }}`))
                                .children(m(msg("Sign in")))
                            : server.signIn === "unreachable"
                              ? Button(h, {
                                  variant: "outline",
                                  size: "sm",
                                  onPress: ToolsSettingsMessage.PressedRecheck(),
                                })
                                  .attr(
                                    "aria-label",
                                    m(msg`Check ${{ server: server.name }} again`),
                                  )
                                  .children(m(msg("Check again")))
                              : null;
                      const menu =
                        config === undefined
                          ? null
                          : Menu.Root(h, {
                              key: `mcp-server-menu-${server.name}`,
                              props: {
                                open: model.menu === server.name,
                                items: [
                                  { value: "edit", label: m(msg("Edit")) },
                                  { value: "remove", label: m(msg("Remove")) },
                                ],
                                side: "bottom",
                                align: "end",
                              },
                              onEmit: Menu.events(h, {
                                onOpen: () =>
                                  ToolsSettingsMessage.OpenedRowMenu({ server: server.name }),
                                onClose: () => ToolsSettingsMessage.ClosedRowMenu(),
                                onPick: (value) =>
                                  ToolsSettingsMessage.PickedRowMenu({
                                    server: server.name,
                                    value,
                                  }),
                              }),
                              view: (rowMenu) =>
                                h.div.class("contents").children(
                                  Button(h, {
                                    variant: "ghost",
                                    size: "icon-sm",
                                    disabled: !canEdit || locked,
                                    element: rowMenu.trigger({ element: h.button }),
                                  })
                                    .attr("title", locked ? managed : undefined)
                                    .attr("aria-label", m(msg`More for ${{ server: server.name }}`))
                                    .children(LucideIcon(h, Ellipsis, { size: 16 })),
                                  Menu.Popup(h, rowMenu).children(
                                    Menu.Item(h, rowMenu, { value: "edit" })
                                      .key("edit")
                                      .children(m(msg("Edit"))),
                                    Menu.Item(h, rowMenu, {
                                      value: "remove",
                                      variant: "destructive",
                                    })
                                      .key("remove")
                                      .children(m(msg("Remove"))),
                                  ),
                                ),
                            });
                      return h.div.key(server.name).children(
                        Settings.Row(h, {
                          title: ServerTitle(
                            h,
                            server.name,
                            server.icon,
                            config?.transport.type === "stdio",
                          ),
                          description: server.summary,
                          status: h.div
                            .class("grid gap-1")
                            .children(
                              serverStatus(server, config, m),
                              locked && managed !== undefined ? h.span.children(managed) : null,
                            ),
                          control: canManage
                            ? h.div.class("flex items-center gap-1.5").children(signInControl, menu)
                            : null,
                        }),
                      );
                    }),
            }),
          ],
        }),
        canManage
          ? AgentServersSection(
              h,
              h.queries.agents,
              { value: model.agentFilter, open: model.agentFilterOpen },
              configs,
              canEdit && !addLocked,
              addLocked ? managed : undefined,
              m,
            )
          : null,
        model.form === null || !canEdit ? null : FormDialog(h, model.form, configs, m),
        model.signIn === null ? null : SignInDialog(h, model.signIn, m),
        (() => {
          const removing = model.removing;
          const server =
            removing === null
              ? undefined
              : Option.getOrNull(AsyncResult.value(h.queries.gateway))?.servers.find(
                  (candidate) => candidate.name === removing.server,
                );
          return removing === null || server === undefined
            ? null
            : RemoveDialog(h, server, removing.busy, m);
        })(),
      );
    },
  })
  .pipe(
    Component.provide([
      GetMcpServerSettings.layer,
      GetMcpGatewayServers.layer,
      GetAgentMcpServers.layer,
      GetSessionGrants.layer,
      SaveServer.layer,
      RemoveServer.layer,
      SignOutServer.layer,
      StartSignIn.layer,
      CompleteSignIn.layer,
      CheckSignInNext.layer,
    ]),
  );

function signInStart(server: string) {
  return StartSignIn.make({ name: server }).pipe(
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
  m: M,
) => {
  const section = (children: View.Children<Msg, never>, headerAction: View.Input<Msg>) =>
    Settings.Section(h, {
      id: "agent-mcp-servers",
      title: m(msg("Found in your agents")),
      description: m(
        msg(
          "Servers your agents load from their own configs. Add one to T3 Code and every agent gets it, with one sign-in kept by T3 Code. The agent's own config stays as it is.",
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
          : Settings.Row(h, { title: m(msg("Reading your agents' configs…")) })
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
  const servers = found
    .filter(
      (server) => shown === ALL_AGENTS || server.sources.some((source) => source.driver === shown),
    )
    .toSorted((left, right) => Number(inT3(left, configs)) - Number(inT3(right, configs)));
  if (servers.length === 0) {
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
  const rows = servers.map((server) => {
    const sources = server.sources
      .map((source) =>
        source.project === undefined ? source.agent : `${source.agent} · ${source.project}`,
      )
      .join(", ");
    const added = inT3(server, configs);
    const key = agentServerKey(server);
    return h.div.key(key).children(
      Settings.Row(h, {
        title: ServerTitle(h, server.name, server.icon, server.transport?.type === "stdio"),
        description:
          server.transport === undefined ? undefined : mcpServerTransportSummary(server.transport),
        status: h.span
          .class("inline-flex flex-wrap items-center gap-1.5")
          .children(
            AgentIcons(h, server.sources),
            added
              ? m(msg`Already in T3 Code. From ${{ agents: sources }}.`)
              : server.unsupported === "sse"
                ? m(msg`Uses SSE, which T3 Code doesn't support. From ${{ agents: sources }}.`)
                : m(msg`From ${{ agents: sources }}.`),
          ),
        control:
          added || server.transport === undefined
            ? null
            : Button(h, {
                size: "sm",
                variant: "outline",
                disabled: !canAdd,
                onPress: ToolsSettingsMessage.PressedImport({ server: server.name, key }),
              })
                .attr("title", addLockedReason)
                .attr("aria-label", m(msg`Add ${{ server: server.name }} to T3 Code`))
                .children(m(msg("Add to T3 Code"))),
      }),
    );
  });
  return section(rows, filterControl);
};
