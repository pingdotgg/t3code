import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import type {
  AgentsAcpSession,
  AgentsProviderSettings,
} from "../../domain/settings/AgentsProvidersModel.ts";
import { AgentsAcpSessionsTag, GetAcpSessions } from "../../queries/settings/GetAcpSessions.ts";
import {
  AgentsAcpProvidersTag,
  ListAcpProviders,
} from "../../queries/settings/ListAcpProviders.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { GetAgentsProviderSettings } from "../../queries/settings/GetAgentsProviderSettings.ts";
import { Button, ConfirmDialog, Input, Settings, Toast } from "../../ui/index.ts";
import { SettingsSelect } from "./DataSelect.ts";

// apps/web's AcpSessionManagementSection: native sessions on demand, the agent's log out, and
// its model provider routing. Lists load only when asked, as each read starts the agent.

const ProviderDraft = Schema.Struct({
  apiType: Schema.String,
  baseUrl: Schema.String,
  headers: Schema.String,
});
type ProviderDraft = typeof ProviderDraft.Type;

const ConfirmSubject = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("deleteSession"), sessionId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("disableProvider"), providerId: Schema.String }),
]);

const Failure = Schema.Struct({ title: Schema.String, description: Schema.String });

/** apps/web's reportFailure: the error's own text, else a generic line. */
const failureOf = (m: M, title: string, error: SettingsAgentsApi.SettingsAgentsError) => ({
  title,
  description:
    ("cause" in error ? thrownErrorMessage(error.cause, m) : null) ??
    thrownErrorMessage(error, m) ??
    m(msg("The ACP operation failed.")),
});

/** The grants as the last read saw them; none while it loads, as apps/web refuses then too. */
const grantsOf = (result: AsyncResult.AsyncResult<AgentsProviderSettings, unknown>) =>
  AsyncResult.isSuccess(result)
    ? result.value
    : { canReadThreads: false, canOperateThreads: false, canManageProviders: false };

const needsImport = (session: AgentsAcpSession) =>
  session.importedThreadId === null || session.nativeHistoryPending === true;

/** apps/web's parseProviderHeaders: blank sends none; otherwise a JSON object of strings. */
export function parseProviderHeaders(
  m: M,
  text: string,
):
  | { readonly ok: true; readonly headers: Record<string, string> | undefined }
  | { readonly ok: false; readonly error: string } {
  if (text.trim().length === 0) return { ok: true, headers: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      error: thrownErrorMessage(error, m) ?? m(msg("Headers must be valid JSON.")),
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: m(msg("Headers must be a JSON object with string values.")) };
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== "string") {
      return { ok: false, error: m(msg("Headers must be a JSON object with string values.")) };
    }
    headers[name] = value;
  }
  return { ok: true, headers };
}

class RefreshAcpSessions extends Command.Service<RefreshAcpSessions>()(
  "settings/AgentsAcpSessions/RefreshAcpSessions",
  { args: {}, success: Component.Noop, invalidates: () => [AgentsAcpSessionsTag] },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(Component.noop)));
}

class RefreshAcpProviders extends Command.Service<RefreshAcpProviders>()(
  "settings/AgentsAcpSessions/RefreshAcpProviders",
  { args: {}, success: Component.Noop, invalidates: () => [AgentsAcpProvidersTag] },
) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(Component.noop)));
}

const SessionTarget = {
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  sessionId: Schema.String,
};

class ImportAcpSession extends Command.Service<ImportAcpSession>()(
  "settings/AgentsAcpSessions/ImportAcpSession",
  {
    args: {
      ...SessionTarget,
      title: Schema.NullOr(Schema.String),
      updatedAt: Schema.NullOr(Schema.String),
    },
    success: Schema.Struct({ threadId: ThreadId, imported: Schema.Boolean }),
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsAcpSessionsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) => api.importAcpSession),
  );
}

class DeleteAcpSession extends Command.Service<DeleteAcpSession>()(
  "settings/AgentsAcpSessions/DeleteAcpSession",
  {
    args: SessionTarget,
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsAcpSessionsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) => api.deleteAcpSession),
  );
}

const ProviderTarget = {
  instanceId: ProviderInstanceId,
  projectId: ProjectId,
  providerId: Schema.String,
};

class SetAcpProvider extends Command.Service<SetAcpProvider>()(
  "settings/AgentsAcpSessions/SetAcpProvider",
  {
    args: {
      ...ProviderTarget,
      apiType: Schema.String,
      baseUrl: Schema.String,
      headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsAcpProvidersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) => api.setAcpProvider),
  );
}

class DisableAcpProvider extends Command.Service<DisableAcpProvider>()(
  "settings/AgentsAcpSessions/DisableAcpProvider",
  {
    args: ProviderTarget,
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsAcpProvidersTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SettingsAgentsApi.SettingsAgentsApi, (api) => api.disableAcpProvider),
  );
}

class LogoutAcp extends Command.Service<LogoutAcp>()("settings/AgentsAcpSessions/LogoutAcp", {
  args: { instanceId: ProviderInstanceId },
  success: Schema.Void,
  error: SettingsAgentsApi.SettingsAgentsError,
  invalidates: () => [AgentsAcpSessionsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      SettingsAgentsApi.SettingsAgentsApi,
      (api) =>
        ({ instanceId }) =>
          api.logoutAcp(instanceId),
    ),
  );
}

export const AcpSessionsMessage = UiSchema.TaggedEnum({
  ChangedProject: { projectId: ProjectId },
  PressedListSessions: {},
  PressedLoadMore: {},
  PressedImport: {
    session: Schema.Struct({
      sessionId: Schema.String,
      title: Schema.NullOr(Schema.String),
      updatedAt: Schema.NullOr(Schema.String),
    }),
  },
  CompletedImport: { imported: Schema.Boolean },
  PressedDelete: { sessionId: Schema.String },
  CompletedDelete: {},
  PressedLogOut: {},
  CompletedLogOut: {},
  PressedListProviders: {},
  ChangedProviderDraft: { providerId: Schema.String, draft: ProviderDraft },
  PressedSaveProvider: { providerId: Schema.String, draft: ProviderDraft },
  CompletedProviderChange: { providerId: Schema.String },
  PressedDisableProvider: { providerId: Schema.String },
  PressedConfirm: {},
  PressedCancelConfirm: {},
  FailedOperation: { failure: Failure },
  FailedList: { list: Schema.Literals(["sessions", "providers"]) },
});
const AcpSessionsModel = Schema.Struct({
  projectId: Schema.NullOr(ProjectId),
  /** "List sessions" was pressed for the current project; the list reads from then on. */
  sessionsListed: Schema.Boolean,
  providersListed: Schema.Boolean,
  importing: Schema.NullOr(Schema.String),
  deleting: Schema.NullOr(Schema.String),
  loggingOut: Schema.Boolean,
  savingProvider: Schema.NullOr(Schema.String),
  /** Unsaved edits by provider; a provider without one shows its current routing. */
  drafts: Schema.Record(Schema.String, ProviderDraft),
  confirm: ConfirmDialog.State(ConfirmSubject),
});
type AcpSessionsModel = typeof AcpSessionsModel.Type;

const projectReset = {
  sessionsListed: false,
  providersListed: false,
  importing: null,
  deleting: null,
  savingProvider: null,
  drafts: {},
} as const;

const draftOf = (
  drafts: AcpSessionsModel["drafts"],
  provider: {
    readonly providerId: string;
    readonly supported: ReadonlyArray<string>;
    readonly current: { readonly apiType: string; readonly baseUrl: string } | null;
  },
): ProviderDraft =>
  drafts[provider.providerId] ?? {
    apiType: provider.current?.apiType ?? provider.supported[0] ?? "",
    baseUrl: provider.current?.baseUrl ?? "",
    headers: "",
  };

const AcpSessionsProps = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  instanceId: ProviderInstanceId,
  projects: Schema.Array(Schema.Struct({ id: ProjectId, title: Schema.String })),
});

/** The project the lists read: the picked one while it exists, else the first. */
const projectOf = (props: typeof AcpSessionsProps.Type, model: AcpSessionsModel) =>
  props.projects.find((project) => project.id === model.projectId)?.id ??
  props.projects[0]?.id ??
  null;

export const AcpSessionsSettingsNoDeps = Html.component({
  name: "AcpSessionsSettings",
  props: AcpSessionsProps,
  model: AcpSessionsModel,
  message: AcpSessionsMessage,
  reads: { i18n: I18n },
  queries: {
    // This session's grants: apps/web reads them per action (read, operate, providers:manage).
    grants: {
      query: GetAgentsProviderSettings,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    config: {
      query: LiveServerConfig,
      args: ({ props }) =>
        props.environmentId === null ? undefined : { environmentId: props.environmentId },
      restore: false,
    },
    sessions: {
      query: GetAcpSessions,
      args: ({ props, model }) => {
        const projectId = projectOf(props, model);
        return model.sessionsListed && projectId !== null
          ? { environmentId: props.environmentId, instanceId: props.instanceId, projectId }
          : undefined;
      },
      // apps/web toasts a failed list or "Load more"; the result keeps the rows it had.
      onChange: (result) =>
        AsyncResult.isFailure(result) ||
        (AsyncResult.isSuccess(result) && result.value.more._tag === "Failed")
          ? AcpSessionsMessage.FailedList({ list: "sessions" })
          : undefined,
    },
    providers: {
      query: ListAcpProviders,
      args: ({ props, model }) => {
        const projectId = projectOf(props, model);
        return model.providersListed && projectId !== null
          ? { environmentId: props.environmentId, instanceId: props.instanceId, projectId }
          : undefined;
      },
      onChange: (result) =>
        AsyncResult.isFailure(result)
          ? AcpSessionsMessage.FailedList({ list: "providers" })
          : undefined,
    },
  },
  // Typed provider headers are write-only secrets; they never reach history.state.
  restore: (model) => ({
    ...model,
    importing: null,
    deleting: null,
    loggingOut: false,
    savingProvider: null,
    drafts: Record.map(model.drafts, (draft) => ({ ...draft, headers: "" })),
    confirm: null,
  }),
}).make({
  init: () => ({
    projectId: null,
    ...projectReset,
    loggingOut: false,
    confirm: null,
  }),
  update: {
    ChangedProject: ($, { projectId }) =>
      projectId === projectOf($.props, $.model)
        ? $.model
        : $.evolve({ projectId, ...projectReset }),
    PressedListSessions: ($) =>
      $.model.sessionsListed
        ? $.reset("sessions").run(RefreshAcpSessions.make({}))
        : $.evolve({ sessionsListed: true }),
    PressedLoadMore: ($) => $.loadMore("sessions"),
    PressedImport: ($, { session }) => {
      const projectId = projectOf($.props, $.model);
      if (
        !grantsOf($.queries.grants).canOperateThreads ||
        projectId === null ||
        $.model.importing !== null
      )
        return $.model;
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({ importing: session.sessionId }).run(
        ImportAcpSession.make({
          instanceId: $.props.instanceId,
          projectId,
          sessionId: session.sessionId,
          title: session.title,
          updatedAt: session.updatedAt,
        }).pipe(
          Command.match({
            onSuccess: ({ imported }) => AcpSessionsMessage.CompletedImport({ imported }),
            onFailure: (error) =>
              AcpSessionsMessage.FailedOperation({
                failure: failureOf(m, m(msg("Could not import ACP session")), error),
              }),
          }),
        ),
      );
    },
    CompletedImport: ($, { imported }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({ importing: null }).send(
        Toast.Owner,
        Toast.add({
          id: "acp-session-imported",
          variant: "success",
          title: imported ? m(msg("ACP session imported")) : m(msg("ACP session already imported")),
        }),
      );
    },
    PressedDelete: ($, { sessionId }) => {
      const m = messagesFor($.reads.i18n.locale);
      const session = AsyncResult.isSuccess($.queries.sessions)
        ? $.queries.sessions.value.items.find((entry) => entry.sessionId === sessionId)
        : undefined;
      return $.evolve({
        confirm: ConfirmDialog.opened(
          {
            title: m(
              msg`Permanently delete native ACP session "${{ session: session?.title ?? sessionId }}"?`,
            ),
            destructive: true,
          },
          { kind: "deleteSession" as const, sessionId },
        ),
      });
    },
    CompletedDelete: ($) => $.evolve({ deleting: null }),
    PressedLogOut: ($) => {
      if ($.model.loggingOut || !grantsOf($.queries.grants).canManageProviders) return $.model;
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({ loggingOut: true }).run(
        LogoutAcp.make({ instanceId: $.props.instanceId }).pipe(
          Command.match({
            onSuccess: () => AcpSessionsMessage.CompletedLogOut(),
            onFailure: (error) =>
              AcpSessionsMessage.FailedOperation({
                failure: failureOf(m, m(msg("Could not log out of ACP agent")), error),
              }),
          }),
        ),
      );
    },
    // apps/web clears the listed sessions; the agent's next list reads as the new account.
    CompletedLogOut: ($) =>
      $.evolve({ loggingOut: false, sessionsListed: false }).reset("sessions"),
    PressedListProviders: ($) =>
      $.model.providersListed
        ? $.run(RefreshAcpProviders.make({}))
        : $.evolve({ providersListed: true }),
    ChangedProviderDraft: ($, { providerId, draft }) =>
      $.evolve({ drafts: (drafts) => ({ ...drafts, [providerId]: draft }) }),
    PressedSaveProvider: ($, { providerId, draft }) => {
      const projectId = projectOf($.props, $.model);
      if (
        !grantsOf($.queries.grants).canManageProviders ||
        projectId === null ||
        $.model.savingProvider !== null
      )
        return $.model;
      if (draft.apiType.length === 0 || draft.baseUrl.length === 0) return $.model;
      const m = messagesFor($.reads.i18n.locale);
      const parsed = parseProviderHeaders(m, draft.headers);
      if (!parsed.ok) {
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "acp-provider-headers-invalid",
            variant: "error",
            title: m(msg("Invalid provider headers")),
            description: parsed.error,
          }),
        );
      }
      return $.evolve({ savingProvider: providerId }).run(
        SetAcpProvider.make({
          instanceId: $.props.instanceId,
          projectId,
          providerId,
          apiType: draft.apiType,
          baseUrl: draft.baseUrl,
          ...(parsed.headers === undefined ? {} : { headers: parsed.headers }),
        }).pipe(
          Command.match({
            onSuccess: () => AcpSessionsMessage.CompletedProviderChange({ providerId }),
            onFailure: (error) =>
              AcpSessionsMessage.FailedOperation({
                failure: failureOf(m, m(msg("Could not configure ACP provider")), error),
              }),
          }),
        ),
      );
    },
    // apps/web reloads the list and resets the changed provider's fields to what it now has.
    CompletedProviderChange: ($, { providerId }) =>
      $.evolve({
        savingProvider: null,
        drafts: ({ [providerId]: _saved, ...rest }) => rest,
      }),
    PressedDisableProvider: ($, { providerId }) => {
      const m = messagesFor($.reads.i18n.locale);
      return $.evolve({
        confirm: ConfirmDialog.opened(
          {
            title: m(msg`Disable ACP provider "${{ provider: providerId }}"?`),
            destructive: true,
          },
          { kind: "disableProvider" as const, providerId },
        ),
      });
    },
    PressedConfirm: ($) => {
      const confirm = $.model.confirm;
      const projectId = projectOf($.props, $.model);
      const closed = { confirm: ConfirmDialog.closed(confirm) };
      if (confirm === null || !confirm.open || projectId === null) return $.evolve(closed);
      const m = messagesFor($.reads.i18n.locale);
      const subject = confirm.subject;
      const grants = grantsOf($.queries.grants);
      if (subject.kind === "deleteSession") {
        return $.model.deleting !== null || !grants.canOperateThreads
          ? $.evolve(closed)
          : $.evolve({ ...closed, deleting: subject.sessionId }).run(
              DeleteAcpSession.make({
                instanceId: $.props.instanceId,
                projectId,
                sessionId: subject.sessionId,
              }).pipe(
                Command.match({
                  onSuccess: () => AcpSessionsMessage.CompletedDelete(),
                  onFailure: (error) =>
                    AcpSessionsMessage.FailedOperation({
                      failure: failureOf(m, m(msg("Could not delete ACP session")), error),
                    }),
                }),
              ),
            );
      }
      return $.model.savingProvider !== null || !grants.canManageProviders
        ? $.evolve(closed)
        : $.evolve({ ...closed, savingProvider: subject.providerId }).run(
            DisableAcpProvider.make({
              instanceId: $.props.instanceId,
              projectId,
              providerId: subject.providerId,
            }).pipe(
              Command.match({
                onSuccess: () =>
                  AcpSessionsMessage.CompletedProviderChange({ providerId: subject.providerId }),
                onFailure: (error) =>
                  AcpSessionsMessage.FailedOperation({
                    failure: failureOf(m, m(msg("Could not disable ACP provider")), error),
                  }),
              }),
            ),
          );
    },
    PressedCancelConfirm: ($) => $.evolve({ confirm: ConfirmDialog.closed($.model.confirm) }),
    FailedOperation: ($, { failure }) =>
      $.evolve({ importing: null, deleting: null, loggingOut: false, savingProvider: null }).send(
        Toast.Owner,
        Toast.add({ id: `acp-failure:${failure.title}`, variant: "error", ...failure }),
      ),
    // A list's failure arrives from its query; the text comes from the result it carries.
    FailedList: ($, { list }) => {
      const m = messagesFor($.reads.i18n.locale);
      const title =
        list === "sessions"
          ? m(msg("Could not list ACP sessions"))
          : m(msg("Could not list ACP providers"));
      const sessions = $.queries.sessions;
      const error =
        list === "providers"
          ? AsyncResult.isFailure($.queries.providers)
            ? Cause.findErrorOption($.queries.providers.cause)
            : Option.none()
          : AsyncResult.isFailure(sessions)
            ? Cause.findErrorOption(sessions.cause)
            : AsyncResult.isSuccess(sessions) && sessions.value.more._tag === "Failed"
              ? Option.some(sessions.value.more.error)
              : Option.none();
      const description = Option.match(error, {
        onNone: () => m(msg("The ACP operation failed.")),
        onSome: (cause) => failureOf(m, title, cause).description,
      });
      return $.send(
        Toast.Owner,
        Toast.add({ id: `acp-list-failed:${list}`, variant: "error", title, description }),
      );
    },
  },
  view: (h, model) => {
    const m = messagesFor(h.reads.i18n.locale);
    const live = AsyncResult.isSuccess(h.queries.config)
      ? h.queries.config.value.providers.find(
          (provider) => provider.instanceId === h.props.instanceId,
        )
      : undefined;
    // Without the pushed provider (no environment), listing stays available as before.
    const canList = live === undefined ? true : live.nativeSessions?.canList === true;
    const canImport =
      live === undefined ||
      live.nativeSessions?.canLoad === true ||
      live.nativeSessions?.canResume === true;
    const canLogout =
      live !== undefined && live.auth.canLogout === true && live.setup?.canAuthenticate !== true;
    const canDelete = live === undefined || live.nativeSessions?.canDelete === true;
    const canConfigureProviders = live?.configurableProviders === true;
    if (!canList && !canLogout && !canConfigureProviders) return h.div.class("contents");

    const grants = AsyncResult.isSuccess(h.queries.grants) ? h.queries.grants.value : null;
    const canRead = grants?.canReadThreads === true;
    const canOperate = grants?.canOperateThreads === true;
    // apps/web's readOnly: without providers:manage the routing and log out are view-only.
    const readOnly = grants?.canManageProviders !== true;
    const projectId = projectOf(h.props, model);
    const sessionsResult = h.queries.sessions;
    const sessionsData = AsyncResult.isSuccess(sessionsResult) ? sessionsResult.value : null;
    const sessions = sessionsData?.items ?? [];
    const loading =
      model.sessionsListed &&
      (AsyncResult.isInitial(sessionsResult) ||
        sessionsResult.waiting ||
        sessionsData?.more._tag === "Loading");
    const hasMore =
      sessionsData !== null &&
      (sessionsData.more._tag === "Available" || sessionsData.more._tag === "Loading");
    const providersResult = h.queries.providers;
    const providers = AsyncResult.isSuccess(providersResult) ? providersResult.value : [];
    const loadingProviders =
      model.providersListed && (AsyncResult.isInitial(providersResult) || providersResult.waiting);
    const projectOperationPending =
      loading ||
      model.importing !== null ||
      model.deleting !== null ||
      loadingProviders ||
      model.savingProvider !== null;
    const projectSelect = (key: string, label: string, width: string) =>
      SettingsSelect(h, {
        key,
        label,
        width,
        value: projectId,
        disabled: !canRead || projectOperationPending,
        options: h.props.projects.map((project) => ({ value: project.id, label: project.title })),
        onChange: (next) => AcpSessionsMessage.ChangedProject({ projectId: next }),
      });

    return h.div.class("grid gap-3").children(
      Settings.Row(h, {
        title: m(msg("Native sessions")),
        description: m(msg("Resume agent-owned conversations as T3 threads.")),
        status:
          canList && h.props.projects.length === 0
            ? m(msg("Add a project before importing sessions."))
            : undefined,
        control: h.div.class("flex flex-wrap items-center gap-2").children(
          canLogout
            ? Button(h, {
                variant: "outline",
                size: "sm",
                disabled: readOnly || model.loggingOut,
                onPress: AcpSessionsMessage.PressedLogOut(),
              }).children(model.loggingOut ? m(msg("Logging out")) : m(msg("Log out")))
            : null,
          canList && h.props.projects.length > 0
            ? [
                projectSelect("acp-sessions-project", m(msg("Project for ACP sessions")), "w-40"),
                Button(h, {
                  variant: "outline",
                  size: "sm",
                  disabled: !canRead || loading || projectId === null,
                  onPress: AcpSessionsMessage.PressedListSessions(),
                }).children(
                  loading
                    ? m(msg("Loading"))
                    : sessions.length === 0
                      ? m(msg("List sessions"))
                      : m(msg("Refresh")),
                ),
              ]
            : null,
        ),
        children:
          canList && (sessions.length > 0 || hasMore)
            ? [
                sessions.length > 0
                  ? h.div.class("divide-y divide-border/60 border-y border-border/60").children(
                      sessions.map((session) =>
                        h.div
                          .key(session.sessionId)
                          .class("flex min-w-0 items-center justify-between gap-3 py-2")
                          .children(
                            h.div.class("min-w-0").children(
                              h.p
                                .attr("dir", "auto")
                                .class("truncate text-xs text-foreground")
                                .children(session.title ?? session.sessionId),
                              h.code
                                .class("block truncate text-3xs text-muted-foreground")
                                .children(session.sessionId),
                            ),
                            h.div.class("flex shrink-0 items-center gap-1").children(
                              Button(h, {
                                variant: "ghost-muted",
                                size: "xs",
                                disabled:
                                  !canOperate ||
                                  !canImport ||
                                  !needsImport(session) ||
                                  model.importing !== null,
                                onPress: AcpSessionsMessage.PressedImport({
                                  session: {
                                    sessionId: session.sessionId,
                                    title: session.title,
                                    updatedAt: session.updatedAt,
                                  },
                                }),
                              }).children(
                                !needsImport(session)
                                  ? m(msg("Imported"))
                                  : model.importing === session.sessionId
                                    ? m(msg("Importing"))
                                    : m(msg({ context: "verb" })`Import`),
                              ),
                              canDelete
                                ? Button(h, {
                                    variant: "ghost-muted",
                                    size: "xs",
                                    disabled:
                                      !canOperate ||
                                      session.importedThreadId !== null ||
                                      model.deleting !== null,
                                    onPress: AcpSessionsMessage.PressedDelete({
                                      sessionId: session.sessionId,
                                    }),
                                  }).children(
                                    model.deleting === session.sessionId
                                      ? m(msg("Deleting"))
                                      : m(msg({ context: "verb, deletes a session" })`Delete`),
                                  )
                                : null,
                            ),
                          ),
                      ),
                    )
                  : null,
                hasMore
                  ? Button(h, {
                      variant: "ghost-muted",
                      size: "xs",
                      disabled: !canRead || loading,
                      onPress: AcpSessionsMessage.PressedLoadMore(),
                    })
                      .class("w-fit")
                      .children(loading ? m(msg("Loading")) : m(msg("Load more")))
                  : null,
              ]
            : [],
      }),
      canConfigureProviders
        ? h.div.class("grid gap-3 border-t border-border/60 px-3 py-3 sm:px-4").children(
            h.div.class("flex flex-wrap items-center justify-between gap-2").children(
              h.div.children(
                h.p
                  .class("text-xs font-medium text-foreground")
                  .children(m(msg("Agent providers"))),
                h.p
                  .class("text-xs text-muted-foreground")
                  .children(m(msg("Configure non-secret routing. Headers are write-only."))),
              ),
              Button(h, {
                variant: "outline",
                size: "xs",
                disabled:
                  !canRead ||
                  loadingProviders ||
                  model.savingProvider !== null ||
                  projectId === null,
                onPress: AcpSessionsMessage.PressedListProviders(),
              }).children(
                loadingProviders
                  ? m(msg("Loading"))
                  : providers.length === 0
                    ? m(msg("List providers"))
                    : m(msg("Refresh")),
              ),
            ),
            !canList && h.props.projects.length > 1
              ? projectSelect(
                  "acp-providers-project",
                  m(msg("Project for ACP providers")),
                  "min-w-48",
                )
              : null,
            providers.length > 0
              ? h.div.class("divide-y divide-border/60 border-y border-border/60").children(
                  providers.map((provider) => {
                    const draft = draftOf(model.drafts, provider);
                    const changed = (update: Partial<ProviderDraft>) =>
                      AcpSessionsMessage.ChangedProviderDraft({
                        providerId: provider.providerId,
                        draft: { ...draft, ...update },
                      });
                    const saving = readOnly || model.savingProvider !== null;
                    return h.div
                      .key(provider.providerId)
                      .class("grid gap-2 py-3")
                      .children(
                        h.div.class("flex items-center justify-between gap-2").children(
                          h.div
                            .class("min-w-0")
                            .children(
                              h.p
                                .class("truncate text-xs font-medium text-foreground")
                                .children(provider.providerId),
                              h.p
                                .class("text-3xs text-muted-foreground")
                                .children(
                                  provider.current === null
                                    ? m(msg({ context: "ACP provider status" })`Disabled`)
                                    : m(msg("Configured")),
                                  provider.required ? ` · ${m(msg("Required"))}` : "",
                                ),
                            ),
                          h.div.class("flex items-center gap-1").children(
                            Button(h, {
                              variant: "outline",
                              size: "xs",
                              disabled:
                                saving ||
                                loadingProviders ||
                                draft.apiType.length === 0 ||
                                draft.baseUrl.length === 0,
                              onPress: AcpSessionsMessage.PressedSaveProvider({
                                providerId: provider.providerId,
                                draft,
                              }),
                            }).children(
                              model.savingProvider === provider.providerId
                                ? m(msg("Saving"))
                                : m(msg({ context: "verb" })`Save`),
                            ),
                            !provider.required && provider.current !== null
                              ? Button(h, {
                                  variant: "ghost-muted",
                                  size: "xs",
                                  disabled: saving || loadingProviders,
                                  onPress: AcpSessionsMessage.PressedDisableProvider({
                                    providerId: provider.providerId,
                                  }),
                                }).children(m(msg("Disable")))
                              : null,
                          ),
                        ),
                        h.div.class("grid gap-2 sm:grid-cols-[9rem_minmax(0,1fr)]").children(
                          SettingsSelect(h, {
                            key: `acp-provider-protocol:${provider.providerId}`,
                            label: m(msg`${{ provider: provider.providerId }} protocol`),
                            value: draft.apiType === "" ? null : draft.apiType,
                            disabled: saving,
                            options: provider.supported.map((protocol) => ({
                              value: protocol,
                              label: protocol,
                            })),
                            onChange: (apiType) => changed({ apiType }),
                          }),
                          Input(h, {
                            value: draft.baseUrl,
                            size: "sm",
                            disabled: saving,
                            onUpdate: (baseUrl) => changed({ baseUrl }),
                          })
                            .attr("type", "url")
                            .attr(
                              "aria-label",
                              m(msg`${{ provider: provider.providerId }} base URL`),
                            )
                            .attr("placeholder", "https://api.example.com"),
                        ),
                        Input(h, {
                          value: draft.headers,
                          size: "sm",
                          disabled: saving,
                          onUpdate: (headers) => changed({ headers }),
                        })
                          .attr("type", "password")
                          .attr(
                            "aria-label",
                            m(msg`${{ provider: provider.providerId }} write-only headers JSON`),
                          )
                          .attr(
                            "placeholder",
                            m(
                              msg`Write-only headers JSON, e.g. ${{ example: '{"Authorization":"Bearer …"}' }}`,
                            ),
                          ),
                      );
                  }),
                )
              : null,
          )
        : null,
      ConfirmDialog.Root(h, {
        key: "acp-confirm",
        m,
        state: model.confirm,
        onConfirm: AcpSessionsMessage.PressedConfirm(),
        onCancel: AcpSessionsMessage.PressedCancelConfirm(),
      }),
    );
  },
});

/** The Commands and reads this section runs; Providers settings provides them with its own. */
export const AgentsAcpSessionsLayers = [
  GetAgentsProviderSettings.layer,
  GetAcpSessions.layer,
  ListAcpProviders.layer,
  RefreshAcpSessions.layer,
  RefreshAcpProviders.layer,
  ImportAcpSession.layer,
  DeleteAcpSession.layer,
  SetAcpProvider.layer,
  DisableAcpProvider.layer,
  LogoutAcp.layer,
] as const;

export const AcpSessionsSettings = AcpSessionsSettingsNoDeps.pipe(
  Component.provide(Layer.mergeAll(...AgentsAcpSessionsLayers)),
);
