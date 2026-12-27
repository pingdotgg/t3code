import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  canImportAcpSession,
  canSignOutOfAcpAgent,
  createAcpSessionList,
  EMPTY_ACP_SESSION_LIST,
  needsAcpSessionImport,
} from "@t3tools/client-runtime/acp-sessions";
import type {
  AcpRegistryConfigurableProvider,
  AcpRegistrySession,
} from "@t3tools/contracts/acpRegistry";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useEnvironmentScope, readEnvironmentScope } from "~/state/session";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type M, msg, T, useGT, useMessages } from "gt-react";

import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { SettingsInset } from "./SettingsInset";
import { SettingsItem } from "./SettingsItem";
import { SettingsRow } from "./settingsLayout";

interface AcpSessionProject {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

function reportFailure(title: string, result: AtomCommandResult<unknown, unknown>, m: M) {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  const error = squashAtomCommandFailure(result);
  toastManager.add({
    type: "error",
    title,
    description:
      error instanceof Error
        ? (thrownErrorMessage(error, m) ?? error.message)
        : m(msg("The ACP operation failed.")),
  });
}

function parseProviderHeaders(
  text: string,
  m: M,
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
      error:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : m(msg("Headers must be valid JSON.")),
    };
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !Object.values(parsed).every((value) => typeof value === "string")
  ) {
    return { ok: false, error: m(msg("Headers must be a JSON object with string values.")) };
  }
  return { ok: true, headers: parsed as Record<string, string> };
}

const NO_SUBSCRIPTION = () => () => {};
const NO_SESSIONS = () => EMPTY_ACP_SESSION_LIST;

interface AcpSessionManagementProps {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly projects: ReadonlyArray<AcpSessionProject>;
  readonly readOnly: boolean;
}

export function AcpSessionManagementSection(props: AcpSessionManagementProps) {
  const [selectedProjectId, setSelectedProjectId] = useState<ProjectId | null>(null);
  const projectId =
    props.projects.find((project) => project.id === selectedProjectId)?.id ??
    props.projects[0]?.id ??
    null;
  if (selectedProjectId !== projectId) setSelectedProjectId(projectId);

  return (
    <InstanceSessionManagement
      key={JSON.stringify([props.environmentId, props.instanceId])}
      {...props}
      projectId={projectId}
      onProjectChange={setSelectedProjectId}
    />
  );
}

function InstanceSessionManagement(
  props: AcpSessionManagementProps & {
    readonly projectId: ProjectId | null;
    readonly onProjectChange: (projectId: ProjectId) => void;
  },
) {
  const m = useMessages();
  const gt = useGT();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const canRead = useEnvironmentScope(props.environmentId, AuthOrchestrationReadScope);
  const { projectId } = props;
  const selectedProject = props.projects.find((project) => project.id === projectId);
  const projectGeneration = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Late continuations must not act on a replaced project scope.
  useLayoutEffect(() => {
    return () => {
      projectGeneration.current += 1;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retiring a project invalidates its pending operations even when the instance stays mounted.
  }, [projectId]);
  const createList = () =>
    projectId === null
      ? null
      : createAcpSessionList({
          environmentId: props.environmentId,
          instanceId: props.instanceId,
          projectId,
        });
  const [list, setList] = useState(createList);
  const { sessions, nextCursor, loading, importingId, deletingId } = useSyncExternalStore(
    list?.subscribe ?? NO_SUBSCRIPTION,
    list?.getState ?? NO_SESSIONS,
  );
  const [loggingOut, setLoggingOut] = useState(false);
  const [providers, setProviders] = useState<ReadonlyArray<AcpRegistryConfigurableProvider>>([]);
  const [loadingProviders, setLoadingProviders] = useState(false);
  const [savingProviderId, setSavingProviderId] = useState<string | null>(null);
  const [providerDrafts, setProviderDrafts] = useState<
    Readonly<Record<string, { apiType: string; baseUrl: string; headers: string }>>
  >({});
  const [previousProjectId, setPreviousProjectId] = useState(projectId);
  if (previousProjectId !== projectId) {
    setPreviousProjectId(projectId);
    setList(createList);
    setProviders([]);
    setLoadingProviders(false);
    setSavingProviderId(null);
    setProviderDrafts({});
  }
  const listSessions = useAtomCommand(serverEnvironment.listAcpRegistrySessions, {
    reportFailure: false,
  });
  const importSession = useAtomCommand(serverEnvironment.importAcpRegistrySession, {
    reportFailure: false,
  });
  const deleteSession = useAtomCommand(serverEnvironment.deleteAcpRegistrySession, {
    reportFailure: false,
  });
  const listProviders = useAtomCommand(serverEnvironment.listAcpRegistryProviders, {
    reportFailure: false,
  });
  const setProvider = useAtomCommand(serverEnvironment.setAcpRegistryProvider, {
    reportFailure: false,
  });
  const disableProvider = useAtomCommand(serverEnvironment.disableAcpRegistryProvider, {
    reportFailure: false,
  });
  const logout = useAtomCommand(serverEnvironment.logoutAcpRegistry, { reportFailure: false });
  const canList = props.provider.nativeSessions?.canList === true;
  const canImport = canImportAcpSession(props.provider);
  const canLogout = canSignOutOfAcpAgent(props.provider);
  const canDelete = props.provider.nativeSessions?.canDelete === true;
  const canConfigureProviders = props.provider.configurableProviders === true;
  const projectOperationPending =
    loading ||
    importingId !== null ||
    deletingId !== null ||
    loadingProviders ||
    savingProviderId !== null;

  if (!canList && !canLogout && !canConfigureProviders) return null;

  const loadSessions = async (cursor?: string) => {
    const generation = projectGeneration.current;
    const result = await list?.load(listSessions, cursor);
    if (result && generation === projectGeneration.current) {
      reportFailure(gt`Could not list ACP sessions`, result, m);
    }
  };

  const importNativeSession = async (session: AcpRegistrySession) => {
    const generation = projectGeneration.current;
    if (!readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)) return;
    const result = await list?.importSession(session, importSession);
    if (!result || generation !== projectGeneration.current) return;
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: result.value.imported ? gt`ACP session imported` : gt`ACP session already imported`,
      });
    }
    reportFailure(gt`Could not import ACP session`, result, m);
  };

  const deleteNativeSession = async (session: AcpRegistrySession) => {
    const generation = projectGeneration.current;
    if (deletingId !== null || session.importedThreadId !== null) return;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Permanently delete native ACP session "${{ session: session.title ?? session.sessionId }}"?`,
      { variant: "destructive" },
    );
    if (
      generation !== projectGeneration.current ||
      !confirmed ||
      !readEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const result = await list?.deleteSession(session, deleteSession);
    if (result && generation === projectGeneration.current) {
      reportFailure(gt`Could not delete ACP session`, result, m);
    }
  };

  const loadProviders = async (resetProviderId?: string) => {
    const generation = projectGeneration.current;
    if (projectId === null || loadingProviders) return;
    setLoadingProviders(true);
    const result = await listProviders({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, projectId },
    });
    if (generation !== projectGeneration.current) return;
    setLoadingProviders(false);
    if (result._tag === "Success") {
      setProviders(result.value.providers);
      setProviderDrafts((current) =>
        Object.fromEntries(
          result.value.providers.map((provider) => [
            provider.providerId,
            (resetProviderId !== undefined && provider.providerId !== resetProviderId
              ? current[provider.providerId]
              : undefined) ?? {
              apiType: provider.current?.apiType ?? provider.supported[0] ?? "",
              baseUrl: provider.current?.baseUrl ?? "",
              headers: "",
            },
          ]),
        ),
      );
      return;
    }
    reportFailure(gt`Could not list ACP providers`, result, m);
  };

  const saveProvider = async (provider: AcpRegistryConfigurableProvider) => {
    const generation = projectGeneration.current;
    if (
      !readEnvironmentScope(props.environmentId, AuthProvidersManageScope) ||
      projectId === null ||
      savingProviderId !== null ||
      loadingProviders
    )
      return;
    const draft = providerDrafts[provider.providerId];
    if (draft === undefined || draft.apiType.length === 0 || draft.baseUrl.length === 0) return;
    const parsedHeaders = parseProviderHeaders(draft.headers, m);
    if (!parsedHeaders.ok) {
      toastManager.add({
        type: "error",
        title: gt`Invalid provider headers`,
        description: parsedHeaders.error,
      });
      return;
    }
    const headers = parsedHeaders.headers;
    setSavingProviderId(provider.providerId);
    const result = await setProvider({
      environmentId: props.environmentId,
      input: {
        instanceId: props.instanceId,
        projectId,
        providerId: provider.providerId,
        apiType: draft.apiType,
        baseUrl: draft.baseUrl,
        ...(headers === undefined ? {} : { headers }),
      },
    });
    if (generation !== projectGeneration.current) return;
    setSavingProviderId(null);
    if (result._tag === "Success") {
      await loadProviders(provider.providerId);
      return;
    }
    reportFailure(gt`Could not configure ACP provider`, result, m);
  };

  const disableConfiguredProvider = async (provider: AcpRegistryConfigurableProvider) => {
    const generation = projectGeneration.current;
    if (projectId === null || savingProviderId !== null || loadingProviders || provider.required)
      return;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Disable ACP provider "${{ provider: provider.providerId }}"?`,
      { variant: "destructive" },
    );
    if (
      generation !== projectGeneration.current ||
      !confirmed ||
      !readEnvironmentScope(props.environmentId, AuthProvidersManageScope)
    )
      return;
    setSavingProviderId(provider.providerId);
    const result = await disableProvider({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId, projectId, providerId: provider.providerId },
    });
    if (generation !== projectGeneration.current) return;
    setSavingProviderId(null);
    if (result._tag === "Success") {
      await loadProviders(provider.providerId);
      return;
    }
    reportFailure(gt`Could not disable ACP provider`, result, m);
  };

  const logoutProvider = async () => {
    if (loggingOut || !readEnvironmentScope(props.environmentId, AuthProvidersManageScope)) return;
    setLoggingOut(true);
    const result = await logout({
      environmentId: props.environmentId,
      input: { instanceId: props.instanceId },
    });
    setLoggingOut(false);
    if (result._tag === "Success") {
      list?.clear();
      return;
    }
    reportFailure(gt`Could not log out of ACP agent`, result, m);
  };

  const projectSelect = (label: string) => (
    <Select
      value={projectId ?? ""}
      disabled={!canRead || projectOperationPending}
      onValueChange={(value) => {
        if (value === null) return;
        props.onProjectChange(value as ProjectId);
      }}
    >
      <SelectTrigger aria-label={label} size="sm">
        <SelectValue dir={selectedProject ? textDirection(selectedProject.title) : undefined}>
          {selectedProject?.title}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {props.projects.map((project) => (
          <SelectItem key={project.id} value={project.id} label={project.title}>
            <span dir={textDirection(project.title)}>{project.title}</span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );

  return (
    <>
      {canList ? (
        <SettingsRow
          title={gt`Sessions kept by the agent`}
          description={gt`Import a conversation to go on with it as a thread.`}
          status={
            props.projects.length === 0 ? gt`Add a project before importing sessions.` : undefined
          }
          control={
            props.projects.length > 0 ? (
              <>
                {projectSelect(gt`Project for ACP sessions`)}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!canRead || loading || projectId === null}
                  onClick={() => void loadSessions()}
                >
                  {loading ? gt`Loading` : sessions.length === 0 ? gt`List sessions` : gt`Refresh`}
                </Button>
              </>
            ) : undefined
          }
        >
          {sessions.length > 0 || nextCursor !== null ? (
            <SettingsInset divided className="mt-3 mb-3">
              {sessions.map((session) => (
                <SettingsItem
                  key={session.sessionId}
                  className="px-3"
                  name={session.title ?? session.sessionId}
                  detail={
                    session.title ? <code className="font-mono">{session.sessionId}</code> : null
                  }
                  actions={
                    <>
                      {canDelete ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost-muted"
                          disabled={
                            !canOperate || session.importedThreadId !== null || deletingId !== null
                          }
                          onClick={() => void deleteNativeSession(session)}
                        >
                          {deletingId === session.sessionId
                            ? gt`Deleting`
                            : gt({ context: "verb, deletes a session" })`Delete`}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={
                          !canOperate ||
                          !canImport ||
                          !needsAcpSessionImport(session) ||
                          importingId !== null
                        }
                        onClick={() => void importNativeSession(session)}
                      >
                        {!needsAcpSessionImport(session)
                          ? gt`Imported`
                          : importingId === session.sessionId
                            ? gt`Importing`
                            : gt({ context: "verb" })`Import`}
                      </Button>
                    </>
                  }
                />
              ))}
              {nextCursor !== null ? (
                <div className="p-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost-muted"
                    disabled={!canRead || loading}
                    onClick={() => void loadSessions(nextCursor)}
                  >
                    {loading ? gt`Loading` : gt`Load more`}
                  </Button>
                </div>
              ) : null}
            </SettingsInset>
          ) : null}
        </SettingsRow>
      ) : null}

      {canConfigureProviders ? (
        <SettingsRow
          title={gt`Model services of this agent`}
          description={gt`Where the agent sends its requests. Saved headers are not shown again.`}
          control={
            <>
              {!canList && props.projects.length > 1
                ? projectSelect(gt`Project for ACP providers`)
                : null}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={
                  !canRead || loadingProviders || savingProviderId !== null || projectId === null
                }
                onClick={() => void loadProviders()}
              >
                {loadingProviders
                  ? gt`Loading`
                  : providers.length === 0
                    ? gt`List providers`
                    : gt`Refresh`}
              </Button>
            </>
          }
        >
          {providers.length > 0 ? (
            <SettingsInset divided className="mt-3 mb-3">
              {providers.map((provider) => {
                const draft = providerDrafts[provider.providerId] ?? {
                  apiType: provider.current?.apiType ?? provider.supported[0] ?? "",
                  baseUrl: provider.current?.baseUrl ?? "",
                  headers: "",
                };
                const updateDraft = (update: Partial<typeof draft>) =>
                  setProviderDrafts((current) => ({
                    ...current,
                    [provider.providerId]: { ...draft, ...update },
                  }));
                return (
                  <SettingsItem
                    key={provider.providerId}
                    className="px-3"
                    name={provider.providerId}
                    status={{
                      tone: provider.current === null ? "muted" : "success",
                      label:
                        provider.current === null
                          ? gt({ context: "ACP provider status" })`Disabled`
                          : gt`Configured`,
                    }}
                    actions={
                      <>
                        {!provider.required && provider.current !== null ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost-muted"
                            disabled={
                              props.readOnly || savingProviderId !== null || loadingProviders
                            }
                            onClick={() => void disableConfiguredProvider(provider)}
                          >
                            <T>Disable</T>
                          </Button>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={
                            props.readOnly ||
                            savingProviderId !== null ||
                            loadingProviders ||
                            draft.apiType.length === 0 ||
                            draft.baseUrl.length === 0
                          }
                          onClick={() => void saveProvider(provider)}
                        >
                          {savingProviderId === provider.providerId
                            ? gt`Saving`
                            : gt({ context: "verb" })`Save`}
                        </Button>
                      </>
                    }
                  >
                    <div className="grid gap-2">
                      <div className="grid gap-2 sm:grid-cols-[9rem_minmax(0,1fr)]">
                        <Select
                          value={draft.apiType}
                          disabled={props.readOnly || savingProviderId !== null}
                          onValueChange={(value) => {
                            if (value !== null) updateDraft({ apiType: value });
                          }}
                        >
                          <SelectTrigger
                            aria-label={gt`${{ provider: provider.providerId }} protocol`}
                            size="sm"
                          >
                            <SelectValue>{draft.apiType}</SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            {provider.supported.map((protocol) => (
                              <SelectItem key={protocol} value={protocol}>
                                {protocol}
                              </SelectItem>
                            ))}
                          </SelectPopup>
                        </Select>
                        <Input
                          size="sm"
                          type="url"
                          aria-label={gt`${{ provider: provider.providerId }} base URL`}
                          placeholder="https://api.example.com"
                          value={draft.baseUrl}
                          disabled={props.readOnly || savingProviderId !== null}
                          onValueChange={(value) => updateDraft({ baseUrl: value })}
                        />
                      </div>
                      <Input
                        size="sm"
                        type="password"
                        aria-label={gt`${{ provider: provider.providerId }} write-only headers JSON`}
                        placeholder={gt`Headers as JSON, e.g. ${{ example: '{"Authorization":"Bearer …"}' }}`}
                        value={draft.headers}
                        disabled={props.readOnly || savingProviderId !== null}
                        onValueChange={(value) => updateDraft({ headers: value })}
                      />
                    </div>
                  </SettingsItem>
                );
              })}
            </SettingsInset>
          ) : null}
        </SettingsRow>
      ) : null}

      {canLogout ? (
        <SettingsRow
          title={gt`Sign out of this agent`}
          description={gt`You sign in again the next time you use it.`}
          control={
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={props.readOnly || loggingOut}
              onClick={() => void logoutProvider()}
            >
              {loggingOut ? gt`Logging out` : gt`Log out`}
            </Button>
          }
        />
      ) : null}
    </>
  );
}
