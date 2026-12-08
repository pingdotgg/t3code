import { useNavigation } from "@react-navigation/native";
import { resolveEffectiveProfile } from "@t3tools/client-runtime/state/sandbox-logic";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { openSandbox } from "../../state/sandbox";
import { isControlPlaneSandboxHost } from "../../state/sandbox-host";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { leaveSettingsPage } from "../settings/settings-navigation";
import { SandboxOperationCard } from "./SandboxOperationCard";
import { MenuSelectRow, TextFieldRow } from "./SandboxFormRows";
import {
  EMPTY_NEW_SANDBOX_DRAFT,
  newSandboxEnsureInput,
  sandboxNameError,
  type NewSandboxDraft,
} from "./sandbox-presentation";
import { useSandboxActions } from "./useSandboxActions";
import { useSandboxHost } from "./useSandboxHost";
import { useSandboxStatus } from "./useSandboxStatus";

export function SandboxNewRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { host } = useSandboxHost();
  const hostId = host?.environmentId ?? null;
  const status = useSandboxStatus(hostId);
  const actions = useSandboxActions(hostId);
  const [draft, setDraft] = useState(EMPTY_NEW_SANDBOX_DRAFT);
  const edit = (change: Partial<NewSandboxDraft>) =>
    setDraft((current) => ({ ...current, ...change }));

  const profiles = status.data?.profiles ?? [];
  const profile = resolveEffectiveProfile(
    profiles,
    status.data?.defaultProfile ?? null,
    draft.profile ?? undefined,
  );
  // Where a sandbox of that profile can be made, its own provider first; empty without a choice.
  const providers = profiles.find((candidate) => candidate.name === profile)?.providers ?? [];
  const provider =
    providers.find((candidate) => candidate.name === draft.provider) ?? providers[0] ?? null;
  const nameError = sandboxNameError(draft.name, m);
  const canCreate = hostId !== null && profile !== null && nameError === null && actions.canOperate;

  const create = async () => {
    if (!canCreate || hostId === null || actions.busy) return;
    const workspace = await openSandbox({
      hostEnvironmentId: hostId,
      rpcInput: newSandboxEnsureInput(draft, profile, providers),
    });
    if (workspace === null) return;
    if (navigation.isFocused()) {
      leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsSandboxes");
    }
    actions.openDraft(workspace);
  };

  return (
    <SettingsScreen title={gt`New sandbox`}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SandboxOperationCard />
        {status.error ? (
          <Text className="px-2 text-base text-danger-foreground">{status.error}</Text>
        ) : null}
        <SettingsSection
          footer={
            host
              ? gt`Created through ${{ host: host.label }}. Leave the name blank to have one made up.`
              : gt`Connect an environment to create sandboxes.`
          }
        >
          <MenuSelectRow
            label={gt`Profile`}
            value={profile ?? (status.data ? gt`None configured` : gt`Loading…`)}
            actions={profiles.map((candidate) => ({
              id: candidate.name,
              title: candidate.name,
              subtitle: candidate.provider,
              state: candidate.name === profile ? ("on" as const) : ("off" as const),
            }))}
            onSelect={(name) => edit({ profile: name, provider: null })}
          />
          {providers.length > 1 && provider ? (
            <MenuSelectRow
              borderTop
              label={gt`Runs on`}
              value={provider.description}
              actions={providers.map((candidate, index) => ({
                id: candidate.name,
                title: candidate.description,
                ...(index === 0 ? { subtitle: gt`The profile's default` } : {}),
                state: candidate.name === provider.name ? ("on" as const) : ("off" as const),
              }))}
              onSelect={(name) => edit({ provider: name })}
            />
          ) : null}
          <TextFieldRow
            borderTop
            label={gt`Name`}
            value={draft.name}
            onChange={(name) => edit({ name })}
            placeholder={gt`Optional`}
            error={nameError}
          />
        </SettingsSection>
        <SettingsSection title={gt`Code`}>
          <TextFieldRow
            label={gt`Repository to clone`}
            value={draft.repo}
            onChange={(repo) => edit({ repo })}
            placeholder={gt`Optional, such as owner/repo or a Git URL`}
            keyboardType="url"
          />
          <TextFieldRow
            borderTop
            label={gt`Branch`}
            value={draft.branch}
            onChange={(branch) => edit({ branch })}
            placeholder={gt`Optional, the default branch otherwise`}
          />
        </SettingsSection>
        {/* A control plane starts each sandbox from its profile's image: it takes no other. */}
        {isControlPlaneSandboxHost(hostId) ? null : (
          <SettingsSection
            title={gt`Image`}
            footer={gt`The image the sandbox starts from. Leave blank to use the profile's own.`}
          >
            <TextFieldRow
              label={gt`Base image`}
              value={draft.baseImage}
              onChange={(baseImage) => edit({ baseImage })}
              placeholder={gt`Default`}
            />
          </SettingsSection>
        )}
        <Button
          label={gt`Create & open`}
          tone="primary"
          fullWidth
          disabled={!canCreate}
          loading={actions.busy}
          onPress={() => void create()}
        />
      </ScrollView>
    </SettingsScreen>
  );
}
