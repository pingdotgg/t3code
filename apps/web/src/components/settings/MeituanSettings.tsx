import { useAtomValue } from "@effect/atom-react";
import {
  meituanAssociationCountLabel,
  meituanToolIdsForSection,
  shouldDiscoverMeituanProjectSources,
  toolSubscriptionsFor,
} from "@t3tools/client-runtime/meituanSettings";
import {
  isMeituanServiceEnabled,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type MeituanOidcMutationResult,
  type ServerSettings,
  type SkillSource,
} from "@t3tools/contracts";
import { listedProjectIssueSources } from "@t3tools/client-runtime/issueSources";
import {
  readMeituanCodeMis,
  resolveMeituanCodeMis,
} from "@t3tools/client-runtime/source-control-clients";
import { useEffect, useEffectEvent, useRef, useState, type ComponentType } from "react";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  ChevronRightIcon,
  ClipboardListIcon,
  GitBranchIcon,
  KeyRoundIcon,
  MessagesSquareIcon,
  PauseIcon,
  RefreshCwIcon,
  UserRoundIcon,
} from "lucide-react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { ServerBrowserSurface } from "~/browser/ServerBrowserSurface";
import { useProjects } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogFooter, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { MeituanCodeSettings, MeituanCodeAuthorizationObserver } from "./MeituanCodeSettings";
import { DaxiangSettings } from "./DaxiangSettings";
import { CloudSandboxSettings } from "./CloudSandboxSettings";
import { SourceControlToolControls, SourceControlToolStatus } from "./SourceControlToolControls";

export type MeituanSection = "code" | "issues" | "daxiang" | "skills";

const titles = {
  code: "Source control",
  issues: "Requirements and delivery",
  daxiang: "DaXiang",
  skills: "Meituan Skills",
} as const;

function ServiceRow({
  icon: Icon,
  title,
  subtitle,
  status,
  onClick,
  toggle,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  subtitle: string;
  status: string;
  onClick: () => void;
  toggle?: { checked: boolean; disabled: boolean; onChange: (value: boolean) => void };
}) {
  const t = useUiTranslation();
  return (
    <div className="flex min-h-18 items-center gap-3 px-3 sm:px-4">
      <button
        type="button"
        className="-mx-3 flex min-h-18 min-w-0 flex-1 items-center gap-3 px-3 py-3.5 text-start transition-colors hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-ring sm:-mx-4 sm:px-4"
        onClick={onClick}
      >
        <Icon className="size-5 shrink-0 text-muted-foreground" />
        <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <span className="min-w-0">
            <span className="block text-sm font-medium">{title}</span>
            <span className="mt-1 block text-xs text-muted-foreground wrap-anywhere">
              {subtitle}
            </span>
          </span>
          <span className="text-xs text-muted-foreground sm:text-end">{status}</span>
        </span>
        <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </button>
      {toggle ? (
        <Switch
          aria-label={t("Enable {name}", { name: title })}
          checked={toggle.checked}
          disabled={toggle.disabled}
          onCheckedChange={toggle.onChange}
        />
      ) : null}
    </div>
  );
}

function useMeituanProjectAssociations(
  environmentId: EnvironmentId,
  settings: ServerSettings,
  enabled: boolean,
  singleProvider: boolean,
) {
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.isScratch,
  );
  const query = useEnvironmentQuery(
    enabled && projects.length
      ? sourceControlEnvironment.issueSources({
          environmentId,
          input: { projectIds: projects.map((project) => project.id) },
        })
      : null,
  );
  const entries = projects
    .map((project) => {
      const saved = settings.issueProjectSources[project.id] ?? [];
      const result = query.data?.find((row) => row.projectId === project.id);
      return {
        project,
        manual: saved.some((source) => source.provider === "meituan"),
        sources: listedProjectIssueSources(
          singleProvider,
          result?.sources ?? [],
          saved,
          result?.provider ?? project.repositoryIdentity?.provider,
        ).filter((source) => source.provider === "meituan"),
      };
    })
    .filter((entry) => entry.sources.length > 0);
  const error = query.error ?? query.data?.find((result) => result.error)?.error ?? null;
  return { projects, query, entries, error };
}

function MeituanSkillSource({ environmentId }: { environmentId: EnvironmentId }) {
  const t = useUiTranslation();
  const query = useEnvironmentQuery(serverEnvironment.skills({ environmentId, input: {} }));
  const sources = query.data?.sources.filter((entry) => entry.kind === "mtskills");
  const source: SkillSource = sources?.find((entry) => entry.enabled) ??
    sources?.[0] ?? {
      id: "meituan",
      label: t("Meituan Skills"),
      kind: "mtskills",
      enabled: false,
      executable: "mtskills",
      registry: "http://r.npm.sankuai.com",
    };
  return (
    <dl className="grid gap-4 text-sm">
      <div className="flex justify-between gap-4">
        <dt>{t("Registry")}</dt>
        <dd className="min-w-0 text-end font-mono text-xs text-muted-foreground wrap-anywhere">
          {source.registry}
        </dd>
      </div>
      <div className="flex justify-between gap-4">
        <dt>{t("Executable")}</dt>
        <dd className="min-w-0 text-end font-mono text-xs text-muted-foreground wrap-anywhere">
          {source.executable || "mtskills"}
        </dd>
      </div>
    </dl>
  );
}

const START_OIDC_MUTATION = { action: "start" } as const;
const CANCEL_OIDC_MUTATION = { action: "cancel" } as const;

function MeituanOidcAuthRow({
  environmentId,
  enabled,
}: {
  environmentId: EnvironmentId;
  enabled: boolean;
}) {
  const t = useUiTranslation();
  const oidcQuery = useEnvironmentQuery(
    serverEnvironment.meituanOidc({ environmentId, input: {} }),
  );
  const mutateOidc = useAtomCommand(serverEnvironment.mutateMeituanOidc, { reportFailure: false });
  const canStart = useAtomValue(
    serverEnvironment.mutateMeituanOidc.permissionAtom(environmentId, START_OIDC_MUTATION),
  );
  const canCancel = useAtomValue(
    serverEnvironment.mutateMeituanOidc.permissionAtom(environmentId, CANCEL_OIDC_MUTATION),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [browserLogin, setBrowserLogin] = useState<MeituanOidcMutationResult>(null);
  const [popupTabs, setPopupTabs] = useState<string[]>([]);
  const threadId = browserLogin?.threadId;
  const viewRef = useRef({ environmentId, mounted: true });
  const cancelledThreadIds = useRef(new Set<string>());
  const cancelLogin = useEffectEvent((targetEnvironmentId: EnvironmentId, id: string) => {
    if (cancelledThreadIds.current.has(id)) return Promise.resolve(null);
    cancelledThreadIds.current.add(id);
    return mutateOidc({
      environmentId: targetEnvironmentId,
      input: { action: "cancel", threadId: id },
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track which settings view owns an active OIDC sign-in session and cancel it on unmount or environment switch.
  useEffect(() => {
    viewRef.current = { environmentId, mounted: true };
    return () => {
      viewRef.current = { environmentId, mounted: false };
      if (threadId) void cancelLogin(environmentId, threadId);
    };
  }, [environmentId, threadId]);

  const visibleTabId = popupTabs.at(-1) ?? browserLogin?.tabId;
  const status = oidcQuery.data?.status ?? "unauthenticated";
  const signingIn = status === "signing_in" || browserLogin !== null;
  const authenticated = status === "authenticated";

  const startSignIn = async () => {
    if (!enabled || !canStart || busy) return;
    const requestEnvironmentId = environmentId;
    setBusy(true);
    setError(null);
    const result = await mutateOidc({ environmentId, input: START_OIDC_MUTATION });
    const view = viewRef.current;
    if (!view.mounted) {
      if (result._tag === "Success" && result.value) {
        void cancelLogin(requestEnvironmentId, result.value.threadId);
      }
      return;
    }
    setBusy(false);
    if (view.environmentId !== requestEnvironmentId) {
      if (result._tag === "Success" && result.value) {
        void cancelLogin(requestEnvironmentId, result.value.threadId);
      }
      return;
    }
    if (result._tag === "Success" && result.value) {
      setBrowserLogin(result.value);
      setPopupTabs([]);
    } else {
      setError(t("Could not start Meituan OIDC sign-in."));
    }
  };

  const cancelSignIn = async () => {
    setError(null);
    if (browserLogin !== null) {
      const active = browserLogin;
      setBrowserLogin(null);
      setPopupTabs([]);
      setBusy(true);
      await cancelLogin(environmentId, active.threadId);
      if (viewRef.current.mounted) {
        setBusy(false);
      }
      return;
    }
    if (status === "signing_in") {
      if (!canCancel || busy) return;
      const requestEnvironmentId = environmentId;
      setBusy(true);
      const result = await mutateOidc({ environmentId, input: CANCEL_OIDC_MUTATION });
      const view = viewRef.current;
      if (!view.mounted) return;
      setBusy(false);
      if (view.environmentId === requestEnvironmentId) {
        if (result._tag === "Success") {
          oidcQuery.refresh();
        } else {
          setError(t("Could not cancel Meituan OIDC sign-in."));
        }
      }
    }
  };

  return (
    <>
      <SettingsRow
        title={
          <span className="flex items-center gap-2">
            <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span>{t("Meituan OIDC authorization")}</span>
          </span>
        }
        description={
          <>
            <span role="status" className="block wrap-anywhere">
              {t(
                signingIn
                  ? "Waiting for OIDC sign-in…"
                  : authenticated
                    ? "Authenticated (auto-renewal) · Powers MCM and local CatPaw / FRIDAY quotas"
                    : "Not authenticated · One-time sign-in with automatic renewal for MCM and local CatPaw / FRIDAY quotas",
              )}
            </span>
            {(error ?? oidcQuery.data?.error) ? (
              <span role="alert" className="mt-1 block text-xs text-destructive">
                {error ?? oidcQuery.data?.error}
              </span>
            ) : null}
          </>
        }
        control={
          <div className="flex shrink-0 items-center gap-2">
            {signingIn && (browserLogin !== null || canCancel) ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void cancelSignIn()}
              >
                {t("Cancel")}
              </Button>
            ) : (
              <Button
                size="xs"
                variant={authenticated ? "outline" : "default"}
                disabled={!enabled || !canStart || busy || signingIn}
                onClick={() => void startSignIn()}
              >
                {t(authenticated ? "Re-authorize" : "Sign in with OIDC")}
              </Button>
            )}
          </div>
        }
      />
      {browserLogin && visibleTabId ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) void cancelSignIn();
          }}
        >
          <DialogPopup className="w-[min(94vw,72rem)] max-w-none" showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>{t("Meituan OIDC sign-in")}</DialogTitle>
            </DialogHeader>
            <div className="h-[min(62dvh,45rem)] min-h-48 overflow-hidden border-y">
              <ServerBrowserSurface
                key={visibleTabId}
                visible
                environmentId={environmentId}
                threadId={browserLogin.threadId}
                tabId={visibleTabId}
                onPopup={(tabId) => setPopupTabs((tabs) => [...tabs, tabId])}
                onGone={() => {
                  if (popupTabs.length > 0 && popupTabs.at(-1) === visibleTabId) {
                    setPopupTabs((tabs) => tabs.slice(0, -1));
                    return;
                  }
                  setBrowserLogin(null);
                  setPopupTabs([]);
                  oidcQuery.refresh();
                }}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => void cancelSignIn()}>
                {t("Cancel")}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

function MeituanMisRow({
  environmentId,
  enabled,
  oidcSupported,
}: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly oidcSupported: boolean;
}) {
  const t = useUiTranslation();
  const saved = useEnvironmentSettings(
    environmentId,
    (settings) => settings.sourceControlHosts.meituan,
  );
  const oidcQuery = useEnvironmentQuery(
    oidcSupported ? serverEnvironment.meituanOidc({ environmentId, input: {} }) : null,
  );
  const canSave = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const manualMis = readMeituanCodeMis(saved);
  const oidcMis = readMeituanCodeMis({ mis: oidcQuery.data?.mis }) || null;
  const effectiveMis = resolveMeituanCodeMis(saved, oidcMis);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const parsedMis = readMeituanCodeMis({ mis: draft });
  const invalid = editing && Boolean(draft.trim() && !parsedMis);
  const dirty = draft.trim() !== manualMis;

  const save = async (nextMis: string) => {
    if (!enabled || !canSave || busy) return;
    setBusy(true);
    setError(null);
    const result = await update({
      environmentId,
      input: {
        patch: {
          sourceControlHosts: {
            meituan: { mis: nextMis },
          },
        },
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setEditing(false);
    } else {
      setError(t("Could not save the MIS ID. Try again."));
    }
  };

  return (
    <SettingsRow
      title={
        <span className="flex items-center gap-2">
          <UserRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span>{t("MIS ID")}</span>
        </span>
      }
      description={
        invalid ? (
          <span role="alert" className="text-xs text-destructive">
            {t("Use letters, numbers, dots, underscores or hyphens, starting with a letter.")}
          </span>
        ) : error ? (
          <span role="alert" className="text-xs text-destructive">
            {error}
          </span>
        ) : undefined
      }
      control={
        editing ? (
          <form
            className="flex flex-wrap items-center justify-end gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (!invalid && dirty) void save(parsedMis);
            }}
          >
            <Input
              aria-label={t("MIS ID")}
              size="compact"
              font="mono"
              className="w-40"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={64}
              placeholder={oidcMis ?? t("Enter your MIS ID")}
              value={draft}
              disabled={busy}
              aria-invalid={invalid}
              onChange={(event) => setDraft(event.target.value)}
            />
            {manualMis ? (
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                disabled={busy}
                onClick={() => void save("")}
              >
                {t(oidcMis ? "Use OIDC" : "Clear")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setError(null);
              }}
            >
              {t("Cancel")}
            </Button>
            <Button type="submit" size="xs" disabled={busy || invalid || !dirty}>
              {t("Save")}
            </Button>
          </form>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {effectiveMis ? (
              <span className="font-mono text-xs font-medium text-foreground">{effectiveMis}</span>
            ) : (
              <span className="text-xs text-muted-foreground">{t("Not set")}</span>
            )}
            {manualMis ? (
              <Badge size="sm" variant="info">
                {t("Manual override")}
              </Badge>
            ) : oidcMis ? (
              <Badge size="sm" variant="outline">
                {t("From OIDC")}
              </Badge>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={!enabled || !canSave}
              onClick={() => {
                setDraft(manualMis);
                setError(null);
                setEditing(true);
              }}
            >
              {t(effectiveMis ? "Edit" : "Set")}
            </Button>
          </div>
        )
      }
    />
  );
}

export function MeituanSettings({
  section,
  onSectionChange,
}: {
  section?: MeituanSection | undefined;
  onSectionChange: (next?: MeituanSection) => void;
}) {
  const { environment } = useSettingsScope();
  const t = useUiTranslation();
  const hash = useLocation({ select: (location) => location.hash });
  const bridge = window.desktopBridge;
  return (
    <SettingsPageContainer>
      {environment?.serverConfig ? (
        <EnvironmentMeituanSettings
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label}
          capabilities={environment.serverConfig.environment.capabilities}
          section={section}
          onSectionChange={onSectionChange}
        />
      ) : bridge?.getCloudSandboxConfig ? (
        <SettingsSection title={t("Service configuration")}>
          <CloudSandboxSettings
            key={hash}
            bridge={bridge}
            initiallyOpen={hash === "cloud-sandbox"}
          />
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}

function EnvironmentMeituanSettings({
  environmentId,
  label,
  capabilities,
  section,
  onSectionChange,
}: {
  environmentId: EnvironmentId;
  label: string;
  capabilities: ExecutionEnvironmentCapabilities;
  section?: MeituanSection | undefined;
  onSectionChange: (next?: MeituanSection) => void;
}) {
  const t = useUiTranslation();
  const navigate = useNavigate();
  const hash = useLocation({ select: (location) => location.hash });
  const searchSection =
    hash.includes("meituan") || hash.includes("daxiang")
      ? hash.includes("skill")
        ? "skills"
        : hash.includes("issue")
          ? "issues"
          : hash.includes("daxiang")
            ? "daxiang"
            : "code"
      : undefined;
  const active = section ?? searchSection;
  const canToggle = capabilities.meituanIntegration === true;
  const settings = useEnvironmentSettings(environmentId, (value) => value);
  const allowed = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const refreshTools = useAtomCommand(sourceControlEnvironment.refreshTools);
  const [busy, setBusy] = useState(false);
  const enabled = settings.meituanIntegrationEnabled;
  const codeEnabled = isMeituanServiceEnabled(settings, "sourceControl");
  const issuesEnabled = isMeituanServiceEnabled(settings, "requirements");
  const daxiangEnabled = isMeituanServiceEnabled(settings, "daxiang");
  const canToggleDaxiang = capabilities.meituanDaxiangToggle === true;
  const associations = useMeituanProjectAssociations(
    environmentId,
    settings,
    issuesEnabled && shouldDiscoverMeituanProjectSources(active),
    capabilities.singleProjectIssueProvider === true,
  );
  const skillQuery = useEnvironmentQuery(serverEnvironment.skills({ environmentId, input: {} }));
  const mutateSkills = useAtomCommand(serverEnvironment.mutateSkills);
  const skillsAllowed = useAtomValue(serverEnvironment.mutateSkills.permissionAtom(environmentId));
  const skillSources =
    skillQuery.data?.sources.filter((source) => source.kind === "mtskills") ?? [];
  const skillSourceEnabled = skillSources.some((source) => source.enabled);
  const skillsEnabled = enabled && skillSourceEnabled;
  const activeToolIds =
    active === "issues"
      ? []
      : meituanToolIdsForSection(active, {
          code: codeEnabled,
          issues: issuesEnabled,
          skills: skillsEnabled,
          daxiang: daxiangEnabled,
        });
  const canRefreshTools = useAtomValue(
    sourceControlEnvironment.refreshTools.permissionAtom(environmentId),
  );
  const discovery = useEnvironmentQuery(
    codeEnabled ? sourceControlEnvironment.discovery({ environmentId, input: {} }) : null,
  );
  const streams = toolSubscriptionsFor(capabilities, activeToolIds);
  const tools = useEnvironmentQuery(
    streams.sourceControl ? sourceControlEnvironment.tools({ environmentId, input: {} }) : null,
  );
  const meituanTools = useEnvironmentQuery(
    streams.meituan ? sourceControlEnvironment.meituanTools({ environmentId, input: {} }) : null,
  );
  const item = discovery.data?.sourceControlProviders.find((entry) => entry.kind === "meituan");
  const availableTools = [...(tools.data?.tools ?? []), ...(meituanTools.data?.tools ?? [])];
  const toolErrors = [
    tools.error,
    meituanTools.error,
    (tools.data?.retrying || meituanTools.data?.retrying) &&
      t("Tool status unavailable. Retrying…"),
  ].filter(Boolean);
  const visibleTools = activeToolIds.flatMap((id) => {
    const match = availableTools.find((tool) => tool.id === id);
    return match ? [match] : [];
  });
  const saveService = async (service: "code" | "issues" | "daxiang" | "skills", value: boolean) => {
    if (
      !enabled ||
      busy ||
      !canToggle ||
      (service === "skills" ? !skillsAllowed || !skillQuery.data : !allowed)
    )
      return;
    setBusy(true);
    if (service === "daxiang") {
      await update({ environmentId, input: { patch: { meituanDaxiangEnabled: value } } });
      setBusy(false);
      return;
    }
    if (service === "skills") {
      const sources: ReadonlyArray<SkillSource> = skillSources.length
        ? skillSources
        : [
            {
              id: "meituan",
              label: t("Meituan Skills"),
              kind: "mtskills",
              enabled: false,
              executable: "mtskills",
              registry: "http://r.npm.sankuai.com",
            },
          ];
      await mutateSkills({
        environmentId,
        input: {
          type: "batch",
          operations: sources.map((source) => ({
            type: "source.save",
            source: { ...source, enabled: value },
          })),
        },
      });
      skillQuery.refresh();
    } else {
      await update({
        environmentId,
        input: {
          patch:
            service === "code"
              ? { meituanSourceControlEnabled: value }
              : { meituanRequirementsEnabled: value },
        },
      });
      discovery.refresh();
    }
    if (capabilities.sourceControlToolMaintenance && !capabilities.toolStatusFollowsSettings)
      void refreshTools({ environmentId, input: {} });
    setBusy(false);
  };
  const toggles = {
    code: {
      checked: settings.meituanSourceControlEnabled,
      disabled: !canToggle || !enabled || !allowed || busy,
      onChange: (value: boolean) => void saveService("code", value),
    },
    issues: {
      checked: settings.meituanRequirementsEnabled,
      disabled: !canToggle || !enabled || !allowed || busy,
      onChange: (value: boolean) => void saveService("issues", value),
    },
    daxiang: {
      checked: settings.meituanDaxiangEnabled,
      disabled: !canToggleDaxiang || !enabled || !allowed || busy,
      onChange: (value: boolean) => void saveService("daxiang", value),
    },
    skills: {
      checked: skillSourceEnabled,
      disabled: !canToggle || !enabled || !skillsAllowed || busy || !skillQuery.data,
      onChange: (value: boolean) => void saveService("skills", value),
    },
  };
  const activeEnabled =
    active === "code"
      ? codeEnabled
      : active === "issues"
        ? issuesEnabled
        : active === "skills"
          ? skillsEnabled
          : active === "daxiang"
            ? daxiangEnabled
            : enabled;
  const selected = (view?: MeituanSection) => {
    if (!view && hash) void navigate({ hash: "", replace: true });
    onSectionChange(view);
  };
  return (
    <div className="grid min-w-0 gap-6">
      {active ? (
        <div className="flex min-h-11 items-center gap-3">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("Back to Meituan integration")}
            onClick={() => selected()}
          >
            <ArrowLeftIcon />
          </Button>
          <h2 className="min-w-0 flex-1 text-lg font-semibold">{t(titles[active])}</h2>
          {(active === "daxiang" ? canToggleDaxiang : canToggle) ? (
            <Switch
              aria-label={t("Enable {name}", { name: t(titles[active]) })}
              checked={toggles[active].checked}
              disabled={toggles[active].disabled}
              onCheckedChange={toggles[active].onChange}
            />
          ) : null}
        </div>
      ) : (
        <SettingsSection title={t("Meituan integration")} hideTitle>
          {capabilities.meituanOidcAuth === true ? (
            <MeituanOidcAuthRow
              key={environmentId}
              environmentId={environmentId}
              enabled={enabled}
            />
          ) : null}
          <MeituanMisRow
            environmentId={environmentId}
            enabled={enabled}
            oidcSupported={capabilities.meituanOidcAuth === true}
          />
        </SettingsSection>
      )}
      {!activeEnabled ? (
        <p role="status" className="flex items-start gap-2 text-sm text-muted-foreground">
          <PauseIcon className="mt-0.5 size-4 shrink-0" />
          <span>
            {t(
              active && enabled
                ? "This service is disabled. Saved settings are retained."
                : active
                  ? "Meituan integration is paused. Saved settings are read-only."
                  : "Automatic Meituan activity is paused. Saved settings and history are retained.",
            )}
            {!enabled ? (
              <>
                {" "}
                <Link
                  to="/settings/labs"
                  hash="meituan-integration-beta"
                  className="text-foreground underline underline-offset-2"
                >
                  {t("Open Labs settings")}
                </Link>
              </>
            ) : null}
          </span>
        </p>
      ) : null}
      {!active ? (
        <SettingsSection title={t("Service configuration")}>
          <ServiceRow
            icon={GitBranchIcon}
            title={t("Source control")}
            subtitle={t("Meituan Code")}
            status={t(
              !enabled
                ? "Paused"
                : !codeEnabled
                  ? "Disabled"
                  : item?.auth.status === "authenticated"
                    ? "Authenticated"
                    : item?.auth.status === "unauthenticated"
                      ? "Not authenticated"
                      : "Status unknown",
            )}
            onClick={() => selected("code")}
            {...(canToggle ? { toggle: toggles.code } : {})}
          />
          <ServiceRow
            icon={ClipboardListIcon}
            title={t("Requirements and delivery")}
            subtitle={t("MEP ONES · MCM")}
            status={
              !enabled
                ? t("Paused")
                : !issuesEnabled
                  ? t("Disabled")
                  : meituanAssociationCountLabel(
                      associations.projects.length,
                      associations.query,
                      associations.entries.length,
                      t,
                    )
            }
            onClick={() =>
              void navigate({
                to: "/settings/requirements",
                search: { machine: environmentId },
                hash: "issue-trackers",
              })
            }
            {...(canToggle ? { toggle: toggles.issues } : {})}
          />
          <ServiceRow
            icon={MessagesSquareIcon}
            title={t("DaXiang")}
            subtitle={t("Application credentials and review messages")}
            status={t(
              !enabled
                ? "Paused"
                : !daxiangEnabled
                  ? "Disabled"
                  : settings.daxiang.clientId && settings.daxiang.clientSecret
                    ? "Configured"
                    : "Not configured",
            )}
            onClick={() => selected("daxiang")}
            {...(canToggleDaxiang ? { toggle: toggles.daxiang } : {})}
          />
          <ServiceRow
            icon={BookOpenIcon}
            title={t("Meituan Skills")}
            subtitle="mtskills"
            status={t(!enabled ? "Paused" : skillsEnabled ? "Enabled" : "Disabled")}
            onClick={() => selected("skills")}
            {...(canToggle ? { toggle: toggles.skills } : {})}
          />
          {window.desktopBridge?.getCloudSandboxConfig ? (
            <CloudSandboxSettings
              key={hash}
              bridge={window.desktopBridge}
              initiallyOpen={hash === "cloud-sandbox"}
            />
          ) : null}
        </SettingsSection>
      ) : active === "code" ? (
        <div className="min-w-0">
          <MeituanCodeSettings
            environmentId={environmentId}
            enabled={activeEnabled}
            reviewersSupported={capabilities.pullRequestDefaultReviewers === true}
            {...(item ? { item } : {})}
            onChanged={discovery.refresh}
          />
        </div>
      ) : (
        <fieldset
          disabled={!activeEnabled || (active === "skills" ? !skillsAllowed : !allowed)}
          className="min-w-0"
        >
          {active === "issues" ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void navigate({
                  to: "/settings/requirements",
                  search: { machine: environmentId },
                  hash: "issue-trackers",
                })
              }
            >
              {t("Issue management")}
            </Button>
          ) : active === "daxiang" ? (
            <DaxiangSettings
              environmentId={environmentId}
              label={label}
              disabled={!activeEnabled || !allowed}
              approvalMonitorSupported={capabilities.daxiangApprovalMonitor === true}
            />
          ) : (
            <MeituanSkillSource environmentId={environmentId} />
          )}
        </fieldset>
      )}
      {toolErrors.length ? (
        <p role="alert" className="text-sm text-destructive">
          {t("Command line tools")}: {toolErrors.join(" · ")}
        </p>
      ) : null}
      {visibleTools.length ? (
        <SettingsSection
          title={t("Command line tools")}
          headerAction={
            canRefreshTools ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={availableTools.some(
                  (entry) => entry.phase === "running" || entry.phase === "verifying",
                )}
                onClick={() => void refreshTools({ environmentId, input: {} })}
              >
                <RefreshCwIcon className="size-3.5" />
                {t("Detect again")}
              </Button>
            ) : null
          }
        >
          {visibleTools.map((tool) => (
            <div
              key={tool.id}
              className="flex flex-wrap items-center justify-between gap-3 px-3 py-3.5 sm:px-4"
            >
              <div>
                <p className="text-sm font-medium">{tool.label}</p>
                <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                  {tool.id === "meituan" ? "code-cli" : tool.id}
                  {" · "}
                  {tool.version ?? t(tool.status === "missing" ? "Not installed" : "Unknown")}
                </p>
                <SourceControlToolStatus tool={tool} />
              </div>
              <SourceControlToolControls
                tool={tool}
                environmentId={environmentId}
                environmentLabel={label}
                busy={availableTools.some(
                  (entry) => entry.phase === "running" || entry.phase === "verifying",
                )}
                showLabel
                oneClick
              />
            </div>
          ))}
        </SettingsSection>
      ) : null}
      {codeEnabled ? (
        <MeituanCodeAuthorizationObserver
          environmentId={environmentId}
          pending={item?.authorization?.status === "pending"}
          onChanged={discovery.refresh}
        />
      ) : null}
    </div>
  );
}
