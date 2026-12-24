import { useNavigation } from "@react-navigation/native";
import { resolveEffectiveDefaultProfile } from "@t3tools/client-runtime/state/sandbox-logic";
import { useGT } from "gt-react-native";
import type { SandboxEnsureInput } from "@t3tools/contracts/sandbox";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SandboxLaunchForm } from "./SandboxLaunchForm";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { openSandbox } from "../../state/sandbox";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { SettingsScreen } from "../settings/components/SettingsScreen";

import { leaveSettingsPage } from "../settings/settings-navigation";
import { SandboxOperationCard } from "./SandboxOperationCard";
import { useSandboxActions } from "./useSandboxActions";
import { useSandboxHost, useSandboxPreferences } from "./useSandboxHost";
import { useSandboxStatus } from "./useSandboxStatus";

export function SandboxNewRouteScreen() {
  const gt = useGT();

  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { host } = useSandboxHost();
  const { defaultProfileOverride } = useSandboxPreferences();
  const hostId = host?.environmentId ?? null;
  const status = useSandboxStatus(hostId);
  const actions = useSandboxActions(hostId);
  const profiles = status.data?.profiles ?? [];
  const effectiveDefaultProfile = resolveEffectiveDefaultProfile(
    profiles,
    status.data?.defaultProfile ?? null,
    defaultProfileOverride,
  );
  const create = async (rpcInput: SandboxEnsureInput) => {
    if (hostId === null || actions.busy || !actions.canOperate) return;
    const workspace = await openSandbox({ hostEnvironmentId: hostId, rpcInput });
    if (!workspace || !navigation.isFocused()) return;
    leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsSandboxes");
    actions.openDraft(workspace);
  };

  return (
    <SettingsScreen title={gt`New sandbox`}>
      <ScrollView
        automaticallyAdjustKeyboardInsets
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
        {host ? (
          <SandboxLaunchForm
            hostId={hostId}
            profiles={profiles}
            sandboxes={status.data?.sandboxes ?? []}
            defaultProfile={effectiveDefaultProfile}
            canCreate={actions.canOperate}
            busy={actions.busy}
            pending={status.isPending}
            allowCodeInput
            onCreate={create}
          />
        ) : (
          <Text className="px-2 text-foreground-muted">{gt`Connect an environment to create sandboxes.`}</Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
