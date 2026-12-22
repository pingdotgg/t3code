import { useState, type ComponentProps } from "react";
import { View } from "react-native";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, isMeituanServiceEnabled, type SkillSource } from "@t3tools/contracts";
import { listedProjectIssueSources } from "@t3tools/client-runtime/issueSources";
import {
  meituanAssociationCountLabel,
  meituanToolIdsForSection,
  shouldDiscoverMeituanProjectSources,
} from "@t3tools/client-runtime/meituanSettings";
import {
  readMeituanCodeMis,
  resolveMeituanCodeMis,
} from "@t3tools/client-runtime/source-control-clients";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { IssuePicker } from "../requirements/IssuePicker";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { MeituanCodeSettingsSection } from "./components/MeituanCodeSettingsSection";
import { SourceControlToolsSection } from "./components/SourceControlToolsSection";
import { DaxiangSettingsSection } from "./DaxiangSettingsSection";
import { WechatSettingsSection } from "./WechatSettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

type Params = { environmentId?: EnvironmentId };
type Props = StaticScreenProps<Params | undefined>;
type Section = "code" | "issues" | "daxiang" | "skills" | "access";

export function SettingsMeituanRouteScreen(props: Props) {
  return <IntegrationScreen {...props} />;
}
export function SettingsMeituanCodeRouteScreen(props: Props) {
  return <IntegrationScreen {...props} section="code" />;
}
export function SettingsMeituanIssuesRouteScreen(props: Props) {
  return <IntegrationScreen {...props} section="issues" />;
}
export function SettingsMeituanDaxiangRouteScreen(props: Props) {
  return <IntegrationScreen {...props} section="daxiang" />;
}
export function SettingsMeituanSkillsRouteScreen(props: Props) {
  return <IntegrationScreen {...props} section="skills" />;
}
export function SettingsSharingAccessRouteScreen(props: Props) {
  return <IntegrationScreen {...props} section="access" />;
}

function IntegrationScreen({ route, section }: Props & { section?: Section }) {
  const t = useUiTranslation();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const [selected, setSelected] = useState(route.params?.environmentId);
  const environment = selected
    ? availableTargets.find((entry) => entry.environmentId === selected)
    : (selectedTargets[0] ?? availableTargets[0]);
  const title =
    section === "code"
      ? "Meituan Code"
      : section === "issues"
        ? "Requirements and delivery"
        : section === "daxiang"
          ? "DaXiang"
          : section === "skills"
            ? "Meituan Skills"
            : section === "access"
              ? "Sharing & access"
              : "Meituan integration";
  return (
    <SettingsScreen title={t(title)}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4 pb-12"
      >
        <IssuePicker
          label={t("Environment")}
          value={environment?.environmentId ?? ""}
          options={availableTargets.map((entry) => ({
            value: entry.environmentId,
            label: entry.label,
          }))}
          onChange={(value) => setSelected(EnvironmentId.make(value))}
        />
        {environment ? (
          section === "access" ? (
            <WechatSettingsSection
              key={environment.environmentId}
              environmentId={environment.environmentId}
            />
          ) : (
            <EnvironmentIntegration
              key={environment.environmentId}
              environment={environment}
              section={section}
            />
          )
        ) : (
          <Text>{t("No environment selected")}</Text>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function ServiceRow({
  toggle,
  ...props
}: ComponentProps<typeof SettingsRow> & {
  toggle?: { checked: boolean; disabled: boolean; onChange: (value: boolean) => void };
}) {
  const t = useUiTranslation();
  return (
    <View className="flex-row items-center">
      <View className="min-w-0 flex-1">
        <SettingsRow {...props} valuePosition="below" />
      </View>
      {toggle ? (
        <View className="pr-4">
          <ThemedSwitch
            accessibilityLabel={t("Enable {name}", { name: t(props.label) })}
            value={toggle.checked}
            disabled={toggle.disabled}
            onValueChange={toggle.onChange}
          />
        </View>
      ) : null}
    </View>
  );
}

function EnvironmentIntegration({
  environment,
  section,
}: {
  environment: SettingsTarget;
  section?: Exclude<Section, "access">;
}) {
  const t = useUiTranslation();
  const navigation = useNavigation();
  const environmentId = environment.environmentId;
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId)) ??
    environment.serverConfig.settings;
  const enabled = settings.meituanIntegrationEnabled;
  const codeEnabled = isMeituanServiceEnabled(settings, "sourceControl");
  const issuesEnabled = isMeituanServiceEnabled(settings, "requirements");
  const daxiangEnabled = isMeituanServiceEnabled(settings, "daxiang");
  const canToggleDaxiang =
    environment.serverConfig.environment.capabilities.meituanDaxiangToggle === true;
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.isScratch,
  );
  const associationsQuery = useEnvironmentQuery(
    issuesEnabled && shouldDiscoverMeituanProjectSources(section) && projects.length
      ? sourceControlEnvironment.issueSources({
          environmentId,
          input: { projectIds: projects.map((project) => project.id) },
        })
      : null,
  );
  const associatedProjectCount = projects.filter((project) => {
    const result = associationsQuery.data?.find((row) => row.projectId === project.id);
    return listedProjectIssueSources(
      environment.serverConfig.environment.capabilities.singleProjectIssueProvider === true,
      result?.sources ?? [],
      settings.issueProjectSources[project.id] ?? [],
      result?.provider ?? project.repositoryIdentity?.provider,
    ).some((source) => source.provider === "meituan");
  }).length;
  const canToggle = environment.serverConfig.environment.capabilities.meituanIntegration === true;
  const needsLegacyRescan =
    environment.serverConfig.environment.capabilities.sourceControlToolMaintenance === true &&
    !environment.serverConfig.environment.capabilities.toolStatusFollowsSettings;
  const allowed = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const [busy, setBusy] = useState(false);
  const skillQuery = useEnvironmentQuery(serverEnvironment.skills({ environmentId, input: {} }));
  const mutateSkills = useAtomCommand(serverEnvironment.mutateSkills);
  const skillsAllowed = useAtomValue(serverEnvironment.mutateSkills.permissionAtom(environmentId));
  const sources = skillQuery.data?.sources.filter((source) => source.kind === "mtskills") ?? [];
  const skillsEnabled = enabled && sources.some((source) => source.enabled);
  const activeToolIds = meituanToolIdsForSection(section, {
    code: codeEnabled,
    issues: issuesEnabled,
    skills: skillsEnabled,
    daxiang: daxiangEnabled,
  });
  const oidcSupported = environment.serverConfig.environment.capabilities.meituanOidcAuth === true;
  const oidcQuery = useEnvironmentQuery(
    oidcSupported ? serverEnvironment.meituanOidc({ environmentId, input: {} }) : null,
  );
  const mutateOidc = useAtomCommand(serverEnvironment.mutateMeituanOidc, { reportFailure: false });
  const canMutateOidc = useAtomValue(
    serverEnvironment.mutateMeituanOidc.permissionAtom(environmentId),
  );
  const manualMis = readMeituanCodeMis(settings.sourceControlHosts.meituan);
  const oidcMis = readMeituanCodeMis({ mis: oidcQuery.data?.mis }) || null;
  const effectiveMis = resolveMeituanCodeMis(settings.sourceControlHosts.meituan, oidcMis);
  const [misExpanded, setMisExpanded] = useState(false);
  const [misDraft, setMisDraft] = useState<string | null>(null);
  const [misError, setMisError] = useState<string | null>(null);
  const misValue = misDraft ?? manualMis;
  const parsedMis = readMeituanCodeMis({ mis: misValue });
  const misInvalid = Boolean(misValue.trim() && !parsedMis);
  const misDirty = misValue.trim() !== manualMis;
  const saveMis = async (nextMis: string) => {
    if (!enabled || !allowed || busy) return;
    setBusy(true);
    setMisError(null);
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
      setMisDraft(null);
      setMisExpanded(false);
    } else {
      setMisError(t("Could not save the MIS ID. Try again."));
    }
  };
  const refreshTools = useAtomCommand(sourceControlEnvironment.refreshTools);
  const discovery = useEnvironmentQuery(
    codeEnabled ? sourceControlEnvironment.discovery({ environmentId, input: {} }) : null,
  );
  const item = discovery.data?.sourceControlProviders.find((entry) => entry.kind === "meituan");
  const current = { ...environment, serverConfig: { ...environment.serverConfig, settings } };
  const activeEnabled =
    section === "code"
      ? codeEnabled
      : section === "issues"
        ? issuesEnabled
        : section === "skills"
          ? skillsEnabled
          : section === "daxiang"
            ? daxiangEnabled
            : enabled;
  const disabled = !activeEnabled || (section === "skills" ? !skillsAllowed : !allowed) || busy;
  const saveService = async (service: "code" | "issues" | "daxiang" | "skills", value: boolean) => {
    if (
      !canToggle ||
      !enabled ||
      busy ||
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
      const targets: ReadonlyArray<SkillSource> = sources.length
        ? sources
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
          operations: targets.map((source) => ({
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
    if (needsLegacyRescan) void refreshTools({ environmentId, input: {} });
    associationsQuery.refresh();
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
      checked: sources.some((source) => source.enabled),
      disabled: !canToggle || !enabled || !skillsAllowed || busy || !skillQuery.data,
      onChange: (value: boolean) => void saveService("skills", value),
    },
  };
  return (
    <>
      {!section ? (
        <SettingsSection>
          {oidcSupported ? (
            <SettingsRow
              icon="person.crop.circle"
              label={t("Meituan OIDC authorization")}
              value={t(
                oidcQuery.data?.status === "signing_in"
                  ? "Waiting for OIDC sign-in…"
                  : oidcQuery.data?.status === "authenticated"
                    ? "Authenticated (auto-renewal)"
                    : "Not authenticated · Sign in from Web or Desktop",
              )}
              valuePosition="below"
              disabled={!enabled || !canMutateOidc || busy}
              onPress={() => {
                void mutateOidc({ environmentId, input: { action: "refresh" } }).then(() =>
                  oidcQuery.refresh(),
                );
              }}
            />
          ) : null}
          <SettingsRow
            icon="person.crop.circle"
            label={t("MIS ID")}
            value={
              effectiveMis
                ? `${effectiveMis} · ${t(manualMis ? "Manual override" : "From OIDC")}`
                : t("Not set")
            }
            valuePosition="below"
            disabled={!enabled || !allowed || busy}
            onPress={() => {
              setMisError(null);
              setMisExpanded((open) => !open);
            }}
          />
          {misExpanded ? (
            <>
              <View className="gap-2 px-4 py-3">
                <AppTextInput
                  accessibilityLabel={t("MIS ID")}
                  value={misValue}
                  onChangeText={setMisDraft}
                  placeholder={oidcMis ?? t("Enter your MIS ID")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  maxLength={64}
                  editable={enabled && allowed && !busy}
                  className="min-h-11 rounded-xl bg-input px-3 py-2 text-base text-foreground"
                />
                {misInvalid ? (
                  <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                    {t(
                      "Use letters, numbers, dots, underscores or hyphens, starting with a letter.",
                    )}
                  </Text>
                ) : misError ? (
                  <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                    {misError}
                  </Text>
                ) : null}
              </View>
              <SettingsRow
                icon="checkmark"
                label={t("Save")}
                disabled={!enabled || !allowed || busy || misInvalid || !misDirty}
                onPress={() => void saveMis(parsedMis)}
              />
              {manualMis ? (
                <SettingsRow
                  icon="arrow.clockwise"
                  label={t(oidcMis ? "Use OIDC" : "Clear")}
                  disabled={!enabled || !allowed || busy}
                  onPress={() => void saveMis("")}
                />
              ) : null}
            </>
          ) : null}
        </SettingsSection>
      ) : null}
      {section && (section === "daxiang" ? canToggleDaxiang : canToggle) ? (
        <SettingsSection>
          <SettingsSwitchRow
            label={t("Enable {name}", {
              name: t(
                section === "code"
                  ? "Source control"
                  : section === "issues"
                    ? "Requirements and delivery"
                    : section === "daxiang"
                      ? "DaXiang"
                      : "Meituan Skills",
              ),
            })}
            value={toggles[section].checked}
            disabled={toggles[section].disabled}
            onValueChange={toggles[section].onChange}
          />
        </SettingsSection>
      ) : null}
      {!activeEnabled ? (
        <Text accessibilityRole="text" className="px-2 text-sm text-foreground-muted">
          {t(
            section && enabled
              ? "This service is disabled. Saved settings are retained."
              : section
                ? "Meituan integration is paused. Saved settings are read-only."
                : "Automatic Meituan activity is paused. Saved settings and history are retained.",
          )}
        </Text>
      ) : null}
      {!enabled ? (
        <SettingsSection>
          <SettingsRow
            icon="arrow.clockwise"
            label={t("Open Maintenance settings")}
            target="SettingsEnvironmentMaintenance"
          />
        </SettingsSection>
      ) : null}
      {!section ? (
        <SettingsSection title={t("Service configuration")}>
          <ServiceRow
            icon="arrow.triangle.branch"
            label={t("Source control")}
            value={t(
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
            onPress={() => navigation.navigate("SettingsMeituanCode", { environmentId })}
            {...(canToggle ? { toggle: toggles.code } : {})}
          />
          <ServiceRow
            icon="ticket"
            label={t("Requirements and delivery")}
            value={
              !enabled
                ? t("Paused")
                : !issuesEnabled
                  ? t("Disabled")
                  : meituanAssociationCountLabel(
                      projects.length,
                      associationsQuery,
                      associatedProjectCount,
                      t,
                    )
            }
            onPress={() => navigation.navigate("SettingsMeituanIssues", { environmentId })}
            {...(canToggle ? { toggle: toggles.issues } : {})}
          />
          <ServiceRow
            icon="bubble.left.and.bubble.right"
            label={t("DaXiang")}
            value={t(
              !enabled
                ? "Paused"
                : !daxiangEnabled
                  ? "Disabled"
                  : settings.daxiang.clientId && settings.daxiang.clientSecret
                    ? "Configured"
                    : "Not configured",
            )}
            onPress={() => navigation.navigate("SettingsMeituanDaxiang", { environmentId })}
            {...(canToggleDaxiang ? { toggle: toggles.daxiang } : {})}
          />
          <ServiceRow
            icon="doc.text"
            label={t("Meituan Skills")}
            value={t(!enabled ? "Paused" : skillsEnabled ? "Enabled" : "Disabled")}
            onPress={() => navigation.navigate("SettingsMeituanSkills", { environmentId })}
            {...(canToggle ? { toggle: toggles.skills } : {})}
          />
        </SettingsSection>
      ) : section === "code" ? (
        <>
          <MeituanCodeSettingsSection
            environment={current}
            disabled={disabled}
            multiple={false}
            initialExpanded
          />
        </>
      ) : section === "issues" ? (
        <SettingsSection>
          <SettingsRow
            icon="ticket"
            label={t("Issue management")}
            onPress={() => navigation.navigate("SettingsRequirements", { environmentId })}
          />
        </SettingsSection>
      ) : section === "daxiang" ? (
        <DaxiangSettingsSection
          environmentId={environmentId}
          disabled={disabled}
          approvalMonitorSupported={
            environment.serverConfig.environment.capabilities.daxiangApprovalMonitor === true
          }
        />
      ) : (
        <MeituanSkillSource environmentId={environmentId} />
      )}
      {activeEnabled && section !== "issues" && activeToolIds.length ? (
        <SourceControlToolsSection environment={current} only={activeToolIds} />
      ) : null}
    </>
  );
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
    <SettingsSection title={t("Meituan Skills")}>
      <View className="gap-4 p-4">
        <Text className="text-sm text-foreground-muted">{source.registry}</Text>
        <Text className="font-mono text-sm text-foreground-muted">
          {source.executable || "mtskills"}
        </Text>
      </View>
    </SettingsSection>
  );
}
