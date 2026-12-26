import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_TEAM_MACHINE_QUOTA,
  TEAM_PROXY_TICKET_PARAM,
  type TeamJoinApprovalMode,
  type TeamMachineAccessLevel,
  type TeamMachineResourceQuota,
  type TeamMeshMachineStatus,
} from "@t3tools/contracts/teamMesh";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openTabDetail } from "../../navigation/rootNavigation.ts";
import { connectExpectedPairingUrl, environmentCatalog } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { teamMeshEnvironment } from "../../state/teamMesh.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, shareUrl, showAlert } from "../../ui/uikit.ts";
import { FieldRow, Note, SettingsPage } from "../settings/controls.tsx";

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
  const m = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const environments = useMemo(
    () =>
      [...catalog.entries.entries()].map(([environmentId, entry]) => ({
        environmentId,
        label: entry.target.label,
        httpBaseUrl:
          entry.target._tag === "PrimaryConnectionTarget" ? entry.target.httpBaseUrl : null,
      })),
    [catalog.entries],
  );
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const activeEnvironment =
    (selectedEnvId !== null
      ? environments.find((env) => env.environmentId === selectedEnvId)
      : undefined) ??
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
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: m(msg("Team & machines")) }} />
      <SettingsPage>
        {activeEnvironment === null ? (
          <Note>
            {m(
              msg(
                "Connect an environment to manage your team hub, machine mesh, and shared threads.",
              ),
            )}
          </Note>
        ) : (
          <>
            {environments.length > 1 ? (
              <GroupedSection title={m(msg("Hub environment"))} separated>
                {environments.map((env) => (
                  <GroupedRow
                    key={env.environmentId}
                    title={env.label}
                    detail={
                      env.environmentId === activeEnvironment.environmentId
                        ? m(msg("Selected"))
                        : undefined
                    }
                    onPress={() => setSelectedEnvId(env.environmentId)}
                  />
                ))}
              </GroupedSection>
            ) : null}

            <SegmentedControl
              compact
              options={[
                { value: "inbox", label: m(msg("Inbox")) },
                { value: "links", label: m(msg("Join")) },
                { value: "machines", label: m(msg("Mesh")) },
                { value: "byos", label: m(msg("BYOS")) },
              ]}
              selected={tab}
              onSelect={setTab}
            />

            {tab === "inbox" ? (
              <TeamInboxTab
                environmentId={activeEnvironment.environmentId}
                onOpenThread={(threadId, title) =>
                  openTabDetail("Chats", "Thread", {
                    environmentId: activeEnvironment.environmentId,
                    threadId,
                    title,
                    subtitle: "",
                  })
                }
              />
            ) : tab === "links" ? (
              companyProjectId !== null ? (
                <TeamJoinLinksTab
                  environmentId={activeEnvironment.environmentId}
                  companyProjectId={companyProjectId}
                />
              ) : (
                <Note>
                  {m(
                    msg(
                      "Create or open a workspace on this environment first to manage team links and machines.",
                    ),
                  )}
                </Note>
              )
            ) : tab === "machines" ? (
              companyProjectId !== null ? (
                <TeamMachinesTab
                  environmentId={activeEnvironment.environmentId}
                  hubHttpBaseUrl={activeEnvironment.httpBaseUrl}
                  companyProjectId={companyProjectId}
                />
              ) : (
                <Note>
                  {m(
                    msg(
                      "Create or open a workspace on this environment first to manage team links and machines.",
                    ),
                  )}
                </Note>
              )
            ) : (
              <TeamByosTab environmentId={activeEnvironment.environmentId} />
            )}
          </>
        )}
      </SettingsPage>
    </View>
  );
}

function TeamInboxTab(props: {
  readonly environmentId: EnvironmentId;
  readonly onOpenThread: (threadId: ThreadId, title: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const inboxResult = useAtomValue(
    teamMeshEnvironment.threadInbox({ environmentId: props.environmentId, input: {} }),
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const items = AsyncResult.isSuccess(inboxResult) ? inboxResult.value.items : [];

  const handleResolve = async (inboxId: (typeof items)[number]["id"]) => {
    setBusyId(inboxId);
    const result = await runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.resolveThreadInbox,
      { environmentId: props.environmentId, input: { inboxId } },
      { reportFailure: false },
    );
    setBusyId(null);
    if (AsyncResult.isFailure(result)) {
      void showAlert(
        m(msg("Could not update inbox")),
        errorMessage(result, m(msg("Could not mark this handoff read."))),
      );
    }
  };

  return (
    <GroupedSection
      title={m(msg("Sent to you"))}
      footer={m(
        msg(
          "Threads teammates handed off to you appear here with collaborator access already granted.",
        ),
      )}
      separated
    >
      {items.length === 0 ? (
        <View layout={{ padding: 16 }}>
          <Text fontSize={14} color={theme.muted}>
            {m(msg("No threads have been sent to you yet."))}
          </Text>
        </View>
      ) : (
        items.map((item) => (
          <View key={item.id} layout={{ padding: 16, gap: 8 }}>
            <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
              {item.threadTitle || item.fromName}
            </Text>
            <Text fontSize={12} color={theme.muted}>
              {m(msg`From ${{ name: item.fromName }}`)}
            </Text>
            {item.note ? (
              <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                {item.note}
              </Text>
            ) : null}
            <View layout={{ flexDirection: "row", gap: 10 }}>
              <View layout={{ flex: 1 }}>
                <Button
                  label={m(msg("Open thread"))}
                  tone="primary"
                  compact
                  fullWidth
                  onPress={() =>
                    props.onOpenThread(
                      item.threadId,
                      item.threadTitle || item.fromName || m(msg("Shared thread")),
                    )
                  }
                />
              </View>
              {item.resolvedAt === null ? (
                <View layout={{ flex: 1 }}>
                  <Button
                    label={busyId === item.id ? m(msg("Saving...")) : m(msg("Mark read"))}
                    compact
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
    </GroupedSection>
  );
}

function TeamJoinLinksTab(props: {
  readonly environmentId: EnvironmentId;
  readonly companyProjectId: ProjectId;
}) {
  const m = useMessages();
  const theme = useTheme();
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
    const result = await runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.createJoinLink,
      {
        environmentId: props.environmentId,
        input: {
          companyProjectId: props.companyProjectId,
          label: label.trim() || m(msg("Team invite")),
          approvalMode,
          defaultAccessLevel: "collaborate",
        },
      },
      { reportFailure: false },
    );
    setCreating(false);
    if (result._tag === "Success") {
      setCreatedUrl(result.value.url);
      return;
    }
    void showAlert(
      m(msg("Could not create join link")),
      errorMessage(result, m(msg("Could not create a public join link."))),
    );
  };

  return (
    <View layout={{ gap: 20 }}>
      <GroupedSection
        title={m(msg("New public join link"))}
        footer={m(
          msg(
            "Teammates open one reusable URL to join your hub without Tailscale accounts or manual pairing links.",
          ),
        )}
        separated
      >
        <FieldRow
          label={m(msg("Label"))}
          defaultValue={label}
          placeholder={m(msg("Engineering team"))}
          onChange={setLabel}
        />
        <View layout={{ padding: 14 }}>
          <SegmentedControl
            compact
            options={[
              { value: "approval", label: m(msg("Approval")) },
              { value: "instant", label: m(msg("Instant")) },
            ]}
            selected={approvalMode}
            onSelect={setApprovalMode}
          />
        </View>
        <View layout={{ paddingLeft: 14, paddingRight: 14, paddingBottom: 14 }}>
          <Button
            label={creating ? m(msg("Creating...")) : m(msg("Create join link"))}
            tone="primary"
            fullWidth
            disabled={creating}
            onPress={() => void handleCreate()}
          />
        </View>
      </GroupedSection>

      {createdUrl !== null ? (
        <GroupedSection title={m(msg("Ready to share"))}>
          <View layout={{ padding: 16, gap: 12 }}>
            <Text fontSize={14} color={theme.foreground} numberOfLines={3}>
              {createdUrl}
            </Text>
            <View layout={{ flexDirection: "row", gap: 10 }}>
              <View layout={{ flex: 1 }}>
                <Button
                  label={m(msg("Copy"))}
                  icon="doc.on.doc"
                  compact
                  fullWidth
                  onPress={() => copyText(createdUrl)}
                />
              </View>
              <View layout={{ flex: 1 }}>
                <Button
                  label={m(msg("Share"))}
                  icon="square.and.arrow.up"
                  tone="primary"
                  compact
                  fullWidth
                  onPress={() => shareUrl(createdUrl)}
                />
              </View>
            </View>
          </View>
        </GroupedSection>
      ) : null}

      {requests.length > 0 ? (
        <GroupedSection title={m(msg("Pending join requests"))} separated>
          {requests.map((request) => (
            <View key={request.id} layout={{ padding: 16, gap: 8 }}>
              <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
                {request.name}
              </Text>
              {request.email ? (
                <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                  {request.email}
                </Text>
              ) : null}
              <View layout={{ flexDirection: "row", gap: 10 }}>
                <View layout={{ flex: 1 }}>
                  <Button
                    label={m(msg("Approve"))}
                    tone="primary"
                    compact
                    fullWidth
                    onPress={() =>
                      void runAtomCommand(
                        appAtomRegistry,
                        teamMeshEnvironment.resolveJoinRequest,
                        {
                          environmentId: props.environmentId,
                          input: { requestId: request.id, decision: "approve" },
                        },
                        { reportFailure: false },
                      )
                    }
                  />
                </View>
                <View layout={{ flex: 1 }}>
                  <Button
                    label={m(msg("Decline"))}
                    compact
                    fullWidth
                    onPress={() =>
                      void runAtomCommand(
                        appAtomRegistry,
                        teamMeshEnvironment.resolveJoinRequest,
                        {
                          environmentId: props.environmentId,
                          input: { requestId: request.id, decision: "decline" },
                        },
                        { reportFailure: false },
                      )
                    }
                  />
                </View>
              </View>
            </View>
          ))}
        </GroupedSection>
      ) : null}

      <GroupedSection title={m(msg("Active links"))} separated>
        {links.length === 0 ? (
          <View layout={{ padding: 16 }}>
            <Text fontSize={14} color={theme.muted}>
              {m(msg("No active public join links yet."))}
            </Text>
          </View>
        ) : (
          links.map((link) => (
            <GroupedRow
              key={link.id}
              title={link.label}
              detail={
                link.revokedAt
                  ? m(msg("Revoked"))
                  : link.approvalMode === "instant"
                    ? m(msg("Instant"))
                    : m(msg("Approval"))
              }
              disabled={link.revokedAt !== null}
              onPress={() => {
                void showAlert(
                  m(msg("Revoke join link?")),
                  m(msg("People with this link will no longer be able to join.")),
                  [
                    { title: m(msg("Cancel")), style: "cancel" },
                    { title: m(msg("Revoke")), style: "destructive" },
                  ],
                ).then((choice) => {
                  if (choice !== 1) return;
                  void runAtomCommand(
                    appAtomRegistry,
                    teamMeshEnvironment.revokeJoinLink,
                    { environmentId: props.environmentId, input: { linkId: link.id } },
                    { reportFailure: false },
                  );
                });
              }}
            />
          ))
        )}
      </GroupedSection>
    </View>
  );
}

function TeamMachinesTab(props: {
  readonly environmentId: EnvironmentId;
  readonly hubHttpBaseUrl: string | null;
  readonly companyProjectId: ProjectId;
}) {
  const m = useMessages();
  const theme = useTheme();
  const preparedConnection = useAtomValue(
    environmentSession.preparedConnectionValueAtom(props.environmentId),
  );
  const resolvedHubHttpBaseUrl =
    Option.getOrNull(preparedConnection)?.httpBaseUrl ?? props.hubHttpBaseUrl;
  const meshResult = useAtomValue(
    teamMeshEnvironment.meshMachines({
      environmentId: props.environmentId,
      input: { companyProjectId: props.companyProjectId },
    }),
  );
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [onboardCommand, setOnboardCommand] = useState<string | null>(null);
  const [quotaSubject, setQuotaSubject] = useState("");
  const [quotaMaxAgents, setQuotaMaxAgents] = useState("4");

  const machines: ReadonlyArray<TeamMeshMachineStatus> = AsyncResult.isSuccess(meshResult)
    ? meshResult.value.machines
    : [];

  const handleConnectProxy = async (machine: TeamMeshMachineStatus) => {
    setConnectingId(machine.environmentId);
    const result = await runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.brokerMachine,
      {
        environmentId: props.environmentId,
        input: {
          companyProjectId: props.companyProjectId,
          environmentId: machine.environmentId,
        },
      },
      { reportFailure: false },
    );
    if (result._tag !== "Success") {
      setConnectingId(null);
      void showAlert(
        m(msg("Could not connect via Hub Proxy")),
        errorMessage(result, m(msg("Could not broker a proxied session for this machine."))),
      );
      return;
    }
    if (result.value.type === "unavailable") {
      setConnectingId(null);
      void showAlert(m(msg("Machine unavailable")), result.value.message);
      return;
    }
    const pairingUrl = buildHubProxyPairingUrl({
      hubHttpBaseUrl: resolvedHubHttpBaseUrl,
      proxyBasePath: result.value.proxyBasePath,
      directUrls: result.value.directUrls,
      credential: result.value.credential,
      hubProxyTicket: result.value.hubProxyTicket,
    });
    if (!pairingUrl) {
      setConnectingId(null);
      void showAlert(
        m(msg("Hub URL unavailable")),
        m(msg("Connect to this hub over HTTPS or Tailscale to proxy remote machines.")),
      );
      return;
    }
    const paired = await runAtomCommand(
      appAtomRegistry,
      connectExpectedPairingUrl,
      {
        pairingUrl,
        expectedEnvironmentId: result.value.environmentId,
      },
      { reportFailure: false },
    );
    setConnectingId(null);
    if (AsyncResult.isFailure(paired)) {
      void showAlert(
        m(msg("Could not pair machine")),
        errorMessage(paired, m(msg("Failed to pair with the proxied machine."))),
      );
      return;
    }
    void showAlert(
      m(msg("Connected")),
      m(msg`${{ name: machine.label }} is now connected through your hub.`),
    );
  };

  const handleCycleAccess = async (machine: TeamMeshMachineStatus) => {
    const subject = quotaSubject.trim();
    if (!subject) {
      void showAlert(
        m(msg("Enter a subject")),
        m(
          msg(
            "Type a teammate subject (for example member:alice or default) in the quota field above.",
          ),
        ),
      );
      return;
    }
    const parsedMax = Number.parseInt(quotaMaxAgents, 10);
    const quota: TeamMachineResourceQuota = {
      ...DEFAULT_TEAM_MACHINE_QUOTA,
      maxConcurrentThreads: Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 4,
    };
    const nextLevel = nextAccessLevel(machine.myAccessLevel);
    const result = await runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.setMachineAccess,
      {
        environmentId: props.environmentId,
        input: {
          companyProjectId: props.companyProjectId,
          environmentId: machine.environmentId,
          subject,
          accessLevel: nextLevel,
          quota,
        },
      },
      { reportFailure: false },
    );
    if (AsyncResult.isFailure(result)) {
      void showAlert(
        m(msg("Could not update access")),
        errorMessage(result, m(msg("Could not update machine access."))),
      );
      return;
    }
    void showAlert(
      m(msg("Access updated")),
      m(msg`Set ${{ subject }} to ${{ level: nextLevel }} on ${{ machine: machine.label }}.`),
    );
  };

  const handleGenerateOnboard = async () => {
    const result = await runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.createOnboardToken,
      {
        environmentId: props.environmentId,
        input: {
          companyProjectId: props.companyProjectId,
          defaultAccessLevel: "collaborate",
        },
      },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      setOnboardCommand(result.value.command);
      return;
    }
    void showAlert(
      m(msg("Could not generate command")),
      errorMessage(result, m(msg("Could not create a machine onboarding token."))),
    );
  };

  return (
    <View layout={{ gap: 20 }}>
      <GroupedSection
        title={m(msg("Onboard a teammate machine"))}
        footer={m(
          msg(
            "Run this command on any macOS, Linux, or Windows computer to join it over Tailscale or an outbound tunnel.",
          ),
        )}
      >
        <View layout={{ padding: 14, gap: 10 }}>
          <Button
            label={m(msg("Generate join-machine command"))}
            tone="primary"
            fullWidth
            onPress={() => void handleGenerateOnboard()}
          />
          {onboardCommand !== null ? (
            <>
              <Text fontSize={12} color={theme.foreground} numberOfLines={0}>
                {onboardCommand}
              </Text>
              <Button
                label={m(msg("Copy command"))}
                icon="doc.on.doc"
                compact
                fullWidth
                onPress={() => copyText(onboardCommand)}
              />
            </>
          ) : null}
        </View>
      </GroupedSection>

      <GroupedSection title={m(msg("Quick quota editor"))} separated>
        <FieldRow
          label={m(msg("Subject"))}
          defaultValue={quotaSubject}
          placeholder={m(msg("member:id or default"))}
          verbatim
          onChange={setQuotaSubject}
        />
        <FieldRow
          label={m(msg("Max agents"))}
          defaultValue={quotaMaxAgents}
          placeholder="4"
          verbatim
          onChange={setQuotaMaxAgents}
        />
      </GroupedSection>

      <GroupedSection title={m(msg("Team machine mesh"))} separated>
        {machines.length === 0 ? (
          <View layout={{ padding: 16 }}>
            <Text fontSize={14} color={theme.muted}>
              {m(msg("No machines registered in this team mesh yet."))}
            </Text>
          </View>
        ) : (
          machines.map((machine) => (
            <View key={machine.environmentId} layout={{ padding: 16, gap: 8 }}>
              <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
                {machine.label}
              </Text>
              <Text fontSize={13} color={theme.muted}>
                {`${machine.online ? m(msg("Online")) : m(msg("Offline"))} · ${machine.transport} · ${machine.myAccessLevel}`}
              </Text>
              <View layout={{ flexDirection: "row", gap: 10 }}>
                {machine.transport !== "home" && machine.proxyBasePath !== null ? (
                  <View layout={{ flex: 1 }}>
                    <Button
                      label={
                        connectingId === machine.environmentId
                          ? m(msg("Connecting..."))
                          : m(msg("Connect via proxy"))
                      }
                      tone="primary"
                      compact
                      fullWidth
                      disabled={connectingId === machine.environmentId}
                      onPress={() => void handleConnectProxy(machine)}
                    />
                  </View>
                ) : null}
                <View layout={{ flex: 1 }}>
                  <Button
                    label={m(msg("Cycle access"))}
                    compact
                    fullWidth
                    onPress={() => void handleCycleAccess(machine)}
                  />
                </View>
              </View>
            </View>
          ))
        )}
      </GroupedSection>
    </View>
  );
}

function TeamByosTab(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const theme = useTheme();
  const accountsResult = useAtomValue(
    teamMeshEnvironment.memberProviders({ environmentId: props.environmentId, input: {} }),
  );
  const [driver, setDriver] = useState<(typeof BYOS_DRIVERS)[number]["value"]>("claudeAgent");
  const [displayName, setDisplayName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [formKey, setFormKey] = useState(0);
  const [saving, setSaving] = useState(false);

  const accounts = AsyncResult.isSuccess(accountsResult) ? accountsResult.value.accounts : [];
  const selectedDriver = BYOS_DRIVERS.find((item) => item.value === driver) ?? BYOS_DRIVERS[0];

  const handleSave = async () => {
    if (!secretValue.trim()) {
      void showAlert(
        m(msg("API key required")),
        m(msg("Paste an API key or subscription token first.")),
      );
      return;
    }
    setSaving(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      teamMeshEnvironment.saveMemberProvider,
      {
        environmentId: props.environmentId,
        input: {
          driver: ProviderDriverKind.make(selectedDriver.value),
          displayName: displayName.trim() || `${selectedDriver.label} BYOS`,
          envVarName: selectedDriver.envVarName,
          secretValue: secretValue.trim(),
        },
      },
      { reportFailure: false },
    );
    setSaving(false);
    if (result._tag === "Success") {
      setDisplayName("");
      setSecretValue("");
      setFormKey((key) => key + 1);
      return;
    }
    void showAlert(
      m(msg("Could not save subscription")),
      errorMessage(result, m(msg("Could not attach your provider key to this machine."))),
    );
  };

  return (
    <View layout={{ gap: 20 }}>
      <GroupedSection
        title={m(msg("Bring your own subscription"))}
        footer={m(
          msg(
            "Keys are stored in the server secret store and exposed as your own selectable provider instance without granting host admin access.",
          ),
        )}
        separated
      >
        <View layout={{ padding: 14 }}>
          <SegmentedControl
            compact
            options={BYOS_DRIVERS.map((item) => ({
              value: item.value,
              label: item.label,
            }))}
            selected={driver}
            onSelect={setDriver}
          />
        </View>
        <FieldRow
          key={`label-${formKey}`}
          label={m(msg("Label"))}
          defaultValue={displayName}
          placeholder={m(msg("My personal key"))}
          onChange={setDisplayName}
        />
        <FieldRow
          key={`token-${formKey}`}
          label={m(msg("Token"))}
          defaultValue={secretValue}
          placeholder={m(msg("Paste API key or token"))}
          secret
          verbatim
          onChange={setSecretValue}
        />
        <View layout={{ paddingLeft: 14, paddingRight: 14, paddingBottom: 14 }}>
          <Button
            label={saving ? m(msg("Saving...")) : m(msg("Attach subscription"))}
            tone="primary"
            fullWidth
            disabled={saving}
            onPress={() => void handleSave()}
          />
        </View>
      </GroupedSection>

      <GroupedSection title={m(msg("Attached personal providers"))} separated>
        {accounts.length === 0 ? (
          <View layout={{ padding: 16 }}>
            <Text fontSize={14} color={theme.muted}>
              {m(msg("You have not attached any personal provider keys on this machine yet."))}
            </Text>
          </View>
        ) : (
          accounts.map((account) => (
            <GroupedRow
              key={account.id}
              title={account.displayName}
              detail={account.driver}
              onPress={() => {
                void showAlert(
                  m(msg("Remove personal provider?")),
                  m(msg`Remove ${{ label: account.displayName }} from this machine?`),
                  [
                    { title: m(msg("Cancel")), style: "cancel" },
                    { title: m(msg("Remove")), style: "destructive" },
                  ],
                ).then((choice) => {
                  if (choice !== 1) return;
                  void runAtomCommand(
                    appAtomRegistry,
                    teamMeshEnvironment.removeMemberProvider,
                    { environmentId: props.environmentId, input: { accountId: account.id } },
                    { reportFailure: false },
                  );
                });
              }}
            />
          ))
        )}
      </GroupedSection>
    </View>
  );
}
