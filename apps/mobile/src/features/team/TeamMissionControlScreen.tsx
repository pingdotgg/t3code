import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_TEAM_MACHINE_QUOTA,
  TEAM_PROXY_TICKET_PARAM,
  type TeamJoinApprovalMode,
  type TeamMachineAccessLevel,
  type TeamMachineResourceQuota,
  type TeamMeshMachineStatus,
} from "@t3tools/contracts/teamMesh";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT } from "gt-react-native";
import { useMemo, useState } from "react";
import { Platform, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { environmentProjects } from "../../state/projects";
import { teamMeshEnvironment } from "../../state/teamMesh";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  pairEnvironment,
  useSavedRemoteConnections,
} from "../../state/use-remote-environment-registry";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";

type MissionTab = "inbox" | "links" | "machines" | "byos";

const ACCESS_LEVELS: ReadonlyArray<TeamMachineAccessLevel> = [
  "none",
  "spectate",
  "collaborate",
  "operate",
  "admin",
];

const BYOS_DRIVERS = [
  { value: "claudeAgent", label: "Claude", envVarName: "ANTHROPIC_API_KEY" },
  { value: "codex", label: "Codex", envVarName: "OPENAI_API_KEY" },
  { value: "cursor", label: "Cursor", envVarName: "CURSOR_API_KEY" },
] as const;

function nextAccessLevel(current: TeamMachineAccessLevel): TeamMachineAccessLevel {
  const index = ACCESS_LEVELS.indexOf(current);
  return ACCESS_LEVELS[(index + 1) % ACCESS_LEVELS.length] ?? "collaborate";
}

function errorMessage(result: AsyncResult.AsyncResult<unknown, unknown>, fallback: string): string {
  if (AsyncResult.isFailure(result)) {
    const err = squashAtomCommandFailure(result);
    if (err instanceof Error && err.message.trim().length > 0) return err.message;
  }
  return fallback;
}

function buildHubProxyPairingUrl(input: {
  readonly hubHttpBaseUrl: string | null;
  readonly proxyBasePath: string;
  readonly directUrls: ReadonlyArray<string>;
  readonly credential: string;
  readonly hubProxyTicket: string;
}): string | null {
  const base = input.hubHttpBaseUrl
    ? `${input.hubHttpBaseUrl.replace(/\/+$/u, "")}${input.proxyBasePath}`
    : (input.directUrls[0] ?? null);
  if (!base) return null;
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}token=${encodeURIComponent(input.credential)}&${TEAM_PROXY_TICKET_PARAM}=${encodeURIComponent(input.hubProxyTicket)}`;
}

export function TeamMissionControlScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const allProjects = useAtomValue(environmentProjects.projectsAtom);

  const environments = useMemo(
    () =>
      Object.entries(savedConnectionsById).map(([id, conn]) => ({
        environmentId: EnvironmentId.make(id),
        label: conn.environmentLabel,
        httpBaseUrl: conn.httpBaseUrl ?? null,
      })),
    [savedConnectionsById],
  );
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const activeEnvironment =
    (selectedEnvId ? environments.find((env) => env.environmentId === selectedEnvId) : undefined) ??
    environments[0] ??
    null;

  const companyProjectId = useMemo<ProjectId | null>(() => {
    if (!activeEnvironment) return null;
    const envProjects = allProjects.filter(
      (project) => project.environmentId === activeEnvironment.environmentId,
    );
    const company = envProjects.find((project) => project.isCompany === true);
    return company?.id ?? envProjects[0]?.id ?? null;
  }, [activeEnvironment, allProjects]);

  const [tab, setTab] = useState<MissionTab>("inbox");

  return (
    <SettingsScreen title={gt`Team & machines`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 24 }}
      >
        {activeEnvironment === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Connect an environment to manage your team hub, machine mesh, and shared threads.</T>
          </Text>
        ) : (
          <>
            {environments.length > 1 ? (
              <SettingsSection title={gt`Hub environment`}>
                {environments.map((env) => (
                  <ListRow
                    key={env.environmentId}
                    label={env.label}
                    detail={
                      env.environmentId === activeEnvironment.environmentId
                        ? gt`Selected`
                        : undefined
                    }
                    selected={env.environmentId === activeEnvironment.environmentId}
                    onPress={() => setSelectedEnvId(env.environmentId)}
                  />
                ))}
              </SettingsSection>
            ) : null}

            <SegmentedControl
              options={[
                { value: "inbox", label: gt`Inbox` },
                { value: "links", label: gt`Join` },
                { value: "machines", label: gt`Mesh` },
                { value: "byos", label: gt`BYOS` },
              ]}
              selected={tab}
              onSelect={setTab}
              size="compact"
            />

            {tab === "inbox" ? (
              <TeamInboxTab
                environmentId={activeEnvironment.environmentId}
                onOpenThread={(threadId) => {
                  selectDetail({
                    name: "Thread",
                    params: {
                      environmentId: String(activeEnvironment.environmentId),
                      threadId: String(threadId),
                    },
                  });
                  if (navigation.canGoBack()) navigation.goBack();
                }}
              />
            ) : tab === "links" ? (
              companyProjectId !== null ? (
                <TeamJoinLinksTab
                  environmentId={activeEnvironment.environmentId}
                  companyProjectId={companyProjectId}
                />
              ) : (
                <NoProjectNotice />
              )
            ) : tab === "machines" ? (
              companyProjectId !== null ? (
                <TeamMachinesTab
                  environmentId={activeEnvironment.environmentId}
                  hubHttpBaseUrl={activeEnvironment.httpBaseUrl}
                  companyProjectId={companyProjectId}
                />
              ) : (
                <NoProjectNotice />
              )
            ) : (
              <TeamByosTab environmentId={activeEnvironment.environmentId} />
            )}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function NoProjectNotice() {
  return (
    <Text className="px-2 text-sm text-foreground-muted">
      <T>Create or open a workspace on this environment first to manage team links and machines.</T>
    </Text>
  );
}

function TeamInboxTab(props: {
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const inboxResult = useAtomValue(
    teamMeshEnvironment.threadInbox({ environmentId: props.environmentId, input: {} }),
  );
  const resolveInbox = useAtomCommand(teamMeshEnvironment.resolveThreadInbox, {
    reportFailure: false,
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const items = AsyncResult.isSuccess(inboxResult) ? inboxResult.value.items : [];

  const handleResolve = async (inboxId: (typeof items)[number]["id"]) => {
    setBusyId(inboxId);
    const result = await resolveInbox({
      environmentId: props.environmentId,
      input: { inboxId },
    });
    setBusyId(null);
    if (AsyncResult.isFailure(result)) {
      Dialog.alert(
        gt`Could not update inbox`,
        errorMessage(result, gt`Could not mark this handoff read.`),
      );
    }
  };

  return (
    <SettingsSection
      title={gt`Sent to you`}
      footer={gt`Threads teammates handed off to you appear here with collaborator access already granted.`}
    >
      {items.length === 0 ? (
        <View className="px-4 py-4">
          <Text className="text-sm text-foreground-muted">
            <T>No threads have been sent to you yet.</T>
          </Text>
        </View>
      ) : (
        items.map((item) => (
          <View key={item.id} className="gap-2 px-4 py-3">
            <Text className="text-base font-medium text-foreground">
              {item.threadTitle || item.fromName}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt`From ${{ name: item.fromName }}`}
            </Text>
            {item.note ? <Text className="text-sm text-foreground-muted">{item.note}</Text> : null}
            <View className="flex-row gap-2 pt-1">
              <View className="flex-1">
                <Button
                  label={gt`Open thread`}
                  tone="primary"
                  size="compact"
                  fullWidth
                  onPress={() => props.onOpenThread(item.threadId)}
                />
              </View>
              {item.resolvedAt === null ? (
                <View className="flex-1">
                  <Button
                    label={busyId === item.id ? gt`Saving...` : gt`Mark read`}
                    size="compact"
                    fullWidth
                    disabled={busyId === item.id}
                    onPress={() => void handleResolve(item.id)}
                  />
                </View>
              ) : null}
            </View>
          </View>
        ))
      )}
    </SettingsSection>
  );
}

function TeamJoinLinksTab(props: {
  readonly environmentId: EnvironmentId;
  readonly companyProjectId: ProjectId;
}) {
  const gt = useGT();
  const linksResult = useAtomValue(
    teamMeshEnvironment.joinLinks({
      environmentId: props.environmentId,
      input: { companyProjectId: props.companyProjectId },
    }),
  );
  const requestsResult = useAtomValue(
    teamMeshEnvironment.joinRequests({
      environmentId: props.environmentId,
      input: { companyProjectId: props.companyProjectId },
    }),
  );
  const createJoinLink = useAtomCommand(teamMeshEnvironment.createJoinLink, {
    reportFailure: false,
  });
  const revokeJoinLink = useAtomCommand(teamMeshEnvironment.revokeJoinLink, {
    reportFailure: false,
  });
  const resolveJoinRequest = useAtomCommand(teamMeshEnvironment.resolveJoinRequest, {
    reportFailure: false,
  });

  const [label, setLabel] = useState("");
  const [approvalMode, setApprovalMode] = useState<TeamJoinApprovalMode>("approval");
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const links = AsyncResult.isSuccess(linksResult) ? linksResult.value.links : [];
  const requests = AsyncResult.isSuccess(requestsResult)
    ? requestsResult.value.requests.filter((request) => request.status === "pending")
    : [];

  const handleCreate = async () => {
    setCreating(true);
    const result = await createJoinLink({
      environmentId: props.environmentId,
      input: {
        companyProjectId: props.companyProjectId,
        label: label.trim() || gt`Team invite`,
        approvalMode,
        defaultAccessLevel: "collaborate",
      },
    });
    setCreating(false);
    if (result._tag === "Success") {
      setCreatedUrl(result.value.url);
      return;
    }
    Dialog.alert(
      gt`Could not create join link`,
      errorMessage(result, gt`Could not create a public join link.`),
    );
  };

  const shareLink = (url: string) => {
    Share.share(Platform.OS === "ios" ? { url } : { message: url }).catch(() => {
      Dialog.alert(gt`Could not share`, gt`Copy the link instead.`);
    });
  };

  return (
    <View className="gap-5">
      <SettingsSection
        title={gt`New public join link`}
        footer={gt`Teammates open one reusable URL to join your hub without Tailscale accounts or manual pairing links.`}
      >
        <ListInputRow
          label={gt`Label`}
          value={label}
          onChangeText={setLabel}
          placeholder={gt`Engineering team`}
        />
        <View className="px-4 py-3">
          <SegmentedControl
            options={[
              { value: "approval", label: gt`Approval` },
              { value: "instant", label: gt`Instant` },
            ]}
            selected={approvalMode}
            onSelect={setApprovalMode}
            size="compact"
          />
        </View>
        <View className="px-4 pb-3">
          <Button
            label={creating ? gt`Creating...` : gt`Create join link`}
            tone="primary"
            fullWidth
            disabled={creating}
            onPress={() => void handleCreate()}
          />
        </View>
      </SettingsSection>

      {createdUrl !== null ? (
        <SettingsSection title={gt`Ready to share`}>
          <View className="gap-3 px-4 py-3">
            <Text selectable numberOfLines={3} className="text-sm text-foreground">
              {createdUrl}
            </Text>
            <View className="flex-row gap-2">
              <View className="flex-1">
                <Button
                  label={gt`Copy`}
                  icon="doc.on.doc"
                  size="compact"
                  fullWidth
                  onPress={() =>
                    void tryCopyTextWithHaptic(createdUrl, { target: "team join link" })
                  }
                />
              </View>
              <View className="flex-1">
                <Button
                  label={gt`Share`}
                  icon="square.and.arrow.up"
                  tone="primary"
                  size="compact"
                  fullWidth
                  onPress={() => shareLink(createdUrl)}
                />
              </View>
            </View>
          </View>
        </SettingsSection>
      ) : null}

      {requests.length > 0 ? (
        <SettingsSection title={gt`Pending join requests`}>
          {requests.map((request) => (
            <View key={request.id} className="gap-2 px-4 py-3">
              <Text className="text-base font-medium text-foreground">{request.name}</Text>
              {request.email ? (
                <Text className="text-sm text-foreground-muted">{request.email}</Text>
              ) : null}
              <View className="flex-row gap-2 pt-1">
                <View className="flex-1">
                  <Button
                    label={gt`Approve`}
                    tone="primary"
                    size="compact"
                    fullWidth
                    onPress={() =>
                      void resolveJoinRequest({
                        environmentId: props.environmentId,
                        input: { requestId: request.id, decision: "approve" },
                      })
                    }
                  />
                </View>
                <View className="flex-1">
                  <Button
                    label={gt`Decline`}
                    size="compact"
                    fullWidth
                    onPress={() =>
                      void resolveJoinRequest({
                        environmentId: props.environmentId,
                        input: { requestId: request.id, decision: "decline" },
                      })
                    }
                  />
                </View>
              </View>
            </View>
          ))}
        </SettingsSection>
      ) : null}

      <SettingsSection title={gt`Active links`}>
        {links.length === 0 ? (
          <View className="px-4 py-4">
            <Text className="text-sm text-foreground-muted">
              <T>No active public join links yet.</T>
            </Text>
          </View>
        ) : (
          links.map((link) => (
            <ListActionRow
              key={link.id}
              label={link.label}
              detail={
                link.revokedAt
                  ? gt`Revoked`
                  : link.approvalMode === "instant"
                    ? gt`Instant`
                    : gt`Approval`
              }
              disabled={link.revokedAt !== null}
              onPress={() => {
                Dialog.confirm({
                  title: gt`Revoke join link?`,
                  message: gt`People with this link will no longer be able to join.`,
                  confirmText: gt`Revoke`,
                  destructive: true,
                  onConfirm: () => {
                    void revokeJoinLink({
                      environmentId: props.environmentId,
                      input: { linkId: link.id },
                    });
                  },
                });
              }}
            />
          ))
        )}
      </SettingsSection>
    </View>
  );
}

function TeamMachinesTab(props: {
  readonly environmentId: EnvironmentId;
  readonly hubHttpBaseUrl: string | null;
  readonly companyProjectId: ProjectId;
}) {
  const gt = useGT();
  const meshResult = useAtomValue(
    teamMeshEnvironment.meshMachines({
      environmentId: props.environmentId,
      input: { companyProjectId: props.companyProjectId },
    }),
  );
  const brokerMachine = useAtomCommand(teamMeshEnvironment.brokerMachine, {
    reportFailure: false,
  });
  const setMachineAccess = useAtomCommand(teamMeshEnvironment.setMachineAccess, {
    reportFailure: false,
  });
  const createOnboardToken = useAtomCommand(teamMeshEnvironment.createOnboardToken, {
    reportFailure: false,
  });

  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [onboardCommand, setOnboardCommand] = useState<string | null>(null);
  const [quotaSubject, setQuotaSubject] = useState("");
  const [quotaMaxAgents, setQuotaMaxAgents] = useState("4");

  const machines: ReadonlyArray<TeamMeshMachineStatus> = AsyncResult.isSuccess(meshResult)
    ? meshResult.value.machines
    : [];

  const handleConnectProxy = async (machine: TeamMeshMachineStatus) => {
    setConnectingId(machine.environmentId);
    const result = await brokerMachine({
      environmentId: props.environmentId,
      input: {
        companyProjectId: props.companyProjectId,
        environmentId: machine.environmentId,
      },
    });
    if (result._tag !== "Success") {
      setConnectingId(null);
      Dialog.alert(
        gt`Could not connect via Hub Proxy`,
        errorMessage(result, gt`Could not broker a proxied session for this machine.`),
      );
      return;
    }
    if (result.value.type === "unavailable") {
      setConnectingId(null);
      Dialog.alert(gt`Machine unavailable`, result.value.message);
      return;
    }
    const pairingUrl = buildHubProxyPairingUrl({
      hubHttpBaseUrl: props.hubHttpBaseUrl,
      proxyBasePath: result.value.proxyBasePath,
      directUrls: result.value.directUrls,
      credential: result.value.credential,
      hubProxyTicket: result.value.hubProxyTicket,
    });
    if (!pairingUrl) {
      setConnectingId(null);
      Dialog.alert(
        gt`Hub URL unavailable`,
        gt`Connect to this hub over HTTPS or Tailscale to proxy remote machines.`,
      );
      return;
    }
    const outcome = await pairEnvironment(pairingUrl, result.value.environmentId);
    setConnectingId(null);
    if (!outcome.ok) {
      Dialog.alert(
        gt`Could not pair machine`,
        outcome.error ?? gt`Failed to pair with the proxied machine.`,
      );
      return;
    }
    Dialog.alert(gt`Connected`, gt`${{ name: machine.label }} is now connected through your hub.`);
  };

  const handleCycleAccess = async (machine: TeamMeshMachineStatus) => {
    const subject = quotaSubject.trim();
    if (!subject) {
      Dialog.alert(
        gt`Enter a subject`,
        gt`Type a teammate subject (for example member:alice or default) in the quota field above.`,
      );
      return;
    }
    const parsedMax = Number.parseInt(quotaMaxAgents, 10);
    const quota: TeamMachineResourceQuota = {
      ...DEFAULT_TEAM_MACHINE_QUOTA,
      maxConcurrentThreads: Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 4,
    };
    const nextLevel = nextAccessLevel(machine.myAccessLevel);
    const result = await setMachineAccess({
      environmentId: props.environmentId,
      input: {
        companyProjectId: props.companyProjectId,
        environmentId: machine.environmentId,
        subject,
        accessLevel: nextLevel,
        quota,
      },
    });
    if (AsyncResult.isFailure(result)) {
      Dialog.alert(
        gt`Could not update access`,
        errorMessage(result, gt`Could not update machine access.`),
      );
      return;
    }
    Dialog.alert(
      gt`Access updated`,
      gt`Set ${{ subject }} to ${{ level: nextLevel }} on ${{ machine: machine.label }}.`,
    );
  };

  const handleGenerateOnboard = async () => {
    const result = await createOnboardToken({
      environmentId: props.environmentId,
      input: {
        companyProjectId: props.companyProjectId,
        defaultAccessLevel: "collaborate",
      },
    });
    if (result._tag === "Success") {
      setOnboardCommand(result.value.command);
      return;
    }
    Dialog.alert(
      gt`Could not generate command`,
      errorMessage(result, gt`Could not create a machine onboarding token.`),
    );
  };

  return (
    <View className="gap-5">
      <SettingsSection
        title={gt`Onboard a teammate machine`}
        footer={gt`Run this command on any macOS, Linux, or Windows computer to join it over Tailscale or an outbound tunnel.`}
      >
        <View className="gap-3 px-4 py-3">
          <Button
            label={gt`Generate join-machine command`}
            tone="primary"
            fullWidth
            onPress={() => void handleGenerateOnboard()}
          />
          {onboardCommand !== null ? (
            <>
              <Text selectable className="font-mono text-xs text-foreground">
                {onboardCommand}
              </Text>
              <Button
                label={gt`Copy command`}
                icon="doc.on.doc"
                size="compact"
                fullWidth
                onPress={() =>
                  void tryCopyTextWithHaptic(onboardCommand, { target: "machine onboard command" })
                }
              />
            </>
          ) : null}
        </View>
      </SettingsSection>

      <SettingsSection title={gt`Quick quota editor`}>
        <ListInputRow
          label={gt`Subject`}
          value={quotaSubject}
          onChangeText={setQuotaSubject}
          placeholder={gt`member:id or default`}
          keyboard="verbatim"
        />
        <ListInputRow
          label={gt`Max agents`}
          value={quotaMaxAgents}
          onChangeText={setQuotaMaxAgents}
          placeholder="4"
          keyboard="verbatim"
        />
      </SettingsSection>

      <SettingsSection title={gt`Team machine mesh`}>
        {machines.length === 0 ? (
          <View className="px-4 py-4">
            <Text className="text-sm text-foreground-muted">
              <T>No machines registered in this team mesh yet.</T>
            </Text>
          </View>
        ) : (
          machines.map((machine) => (
            <View key={machine.environmentId} className="gap-2 px-4 py-3">
              <Text className="text-base font-medium text-foreground">{machine.label}</Text>
              <Text className="text-xs text-foreground-muted">
                {machine.online ? gt`Online` : gt`Offline`} · {machine.transport} ·{" "}
                {machine.myAccessLevel}
              </Text>
              <View className="flex-row gap-2 pt-1">
                {machine.transport !== "home" && machine.proxyBasePath !== null ? (
                  <View className="flex-1">
                    <Button
                      label={
                        connectingId === machine.environmentId
                          ? gt`Connecting...`
                          : gt`Connect via proxy`
                      }
                      tone="primary"
                      size="compact"
                      fullWidth
                      disabled={connectingId === machine.environmentId}
                      onPress={() => void handleConnectProxy(machine)}
                    />
                  </View>
                ) : null}
                <View className="flex-1">
                  <Button
                    label={gt`Cycle access`}
                    size="compact"
                    fullWidth
                    onPress={() => void handleCycleAccess(machine)}
                  />
                </View>
              </View>
            </View>
          ))
        )}
      </SettingsSection>
    </View>
  );
}

function TeamByosTab(props: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const accountsResult = useAtomValue(
    teamMeshEnvironment.memberProviders({ environmentId: props.environmentId, input: {} }),
  );
  const saveProvider = useAtomCommand(teamMeshEnvironment.saveMemberProvider, {
    reportFailure: false,
  });
  const removeProvider = useAtomCommand(teamMeshEnvironment.removeMemberProvider, {
    reportFailure: false,
  });

  const [driver, setDriver] = useState<(typeof BYOS_DRIVERS)[number]["value"]>("claudeAgent");
  const [displayName, setDisplayName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [saving, setSaving] = useState(false);

  const accounts = AsyncResult.isSuccess(accountsResult) ? accountsResult.value.accounts : [];
  const selectedDriver = BYOS_DRIVERS.find((item) => item.value === driver) ?? BYOS_DRIVERS[0];

  const handleSave = async () => {
    if (!secretValue.trim()) {
      Dialog.alert(gt`API key required`, gt`Paste an API key or subscription token first.`);
      return;
    }
    setSaving(true);
    const result = await saveProvider({
      environmentId: props.environmentId,
      input: {
        driver: ProviderDriverKind.make(selectedDriver.value),
        displayName: displayName.trim() || `${selectedDriver.label} BYOS`,
        envVarName: selectedDriver.envVarName,
        secretValue: secretValue.trim(),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setDisplayName("");
      setSecretValue("");
      return;
    }
    Dialog.alert(
      gt`Could not save subscription`,
      errorMessage(result, gt`Could not attach your provider key to this machine.`),
    );
  };

  return (
    <View className="gap-5">
      <SettingsSection
        title={gt`Bring your own subscription`}
        footer={gt`Keys are stored in the server secret store and exposed as your own selectable provider instance without granting host admin access.`}
      >
        <View className="px-4 py-3">
          <SegmentedControl
            options={BYOS_DRIVERS.map((item) => ({
              value: item.value,
              label: item.label,
            }))}
            selected={driver}
            onSelect={setDriver}
            size="compact"
          />
        </View>
        <ListInputRow
          label={gt`Label`}
          value={displayName}
          onChangeText={setDisplayName}
          placeholder={gt`My personal key`}
        />
        <ListInputRow
          label={gt`Token`}
          value={secretValue}
          onChangeText={setSecretValue}
          placeholder={gt`Paste API key or token`}
          secret
          keyboard="verbatim"
        />
        <View className="px-4 pb-3">
          <Button
            label={saving ? gt`Saving...` : gt`Attach subscription`}
            tone="primary"
            fullWidth
            disabled={saving}
            onPress={() => void handleSave()}
          />
        </View>
      </SettingsSection>

      <SettingsSection title={gt`Attached personal providers`}>
        {accounts.length === 0 ? (
          <View className="px-4 py-4">
            <Text className="text-sm text-foreground-muted">
              <T>You have not attached any personal provider keys on this machine yet.</T>
            </Text>
          </View>
        ) : (
          accounts.map((account) => (
            <ListActionRow
              key={account.id}
              label={account.displayName}
              detail={account.driver}
              onPress={() => {
                Dialog.confirm({
                  title: gt`Remove personal provider?`,
                  message: gt`Remove ${{ label: account.displayName }} from this machine?`,
                  confirmText: gt`Remove`,
                  destructive: true,
                  onConfirm: () => {
                    void removeProvider({
                      environmentId: props.environmentId,
                      input: { accountId: account.id },
                    });
                  },
                });
              }}
            />
          ))
        )}
      </SettingsSection>
    </View>
  );
}
