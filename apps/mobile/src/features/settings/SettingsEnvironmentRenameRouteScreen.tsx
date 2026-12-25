import { useGT, T } from "gt-react-native";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";
import { ActivityIndicator, Alert, Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";

export type SettingsEnvironmentRenameParams = {
  readonly environmentId: EnvironmentId;
};

export function SettingsEnvironmentRenameRouteScreen({
  route,
}: StaticScreenProps<SettingsEnvironmentRenameParams>) {
  const gt = useGT();

  const navigation = useNavigation();
  const { connectedEnvironments } = useRemoteConnections();
  const environment = connectedEnvironments.find(
    (candidate) => candidate.environmentId === route.params.environmentId,
  );
  const [label, setLabel] = useState(environment?.environmentLabel ?? "");
  const [saving, setSaving] = useState(false);
  const renameEnvironment = useAtomCommand(serverEnvironment.updateEnvironmentLabel, {
    reportFailure: false,
  });

  const save = async () => {
    const nextLabel = label.trim();
    const duplicate =
      nextLabel.length > 0 &&
      connectedEnvironments.some(
        (candidate) =>
          candidate.environmentId !== route.params.environmentId &&
          candidate.environmentLabel === nextLabel,
      );
    if (duplicate) {
      Alert.alert(
        gt`Duplicate environment name`,
        gt`Another environment is already named "${{ nextLabel: String(nextLabel) }}". Use this name for both environments?`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Use Name`, onPress: () => void submit(nextLabel) },
        ],
      );
      return;
    }
    await submit(nextLabel);
  };

  const submit = async (nextLabel: string) => {
    setSaving(true);
    const result = await renameEnvironment({
      environmentId: route.params.environmentId,
      input: nextLabel,
    });
    setSaving(false);
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      Alert.alert(
        gt`Could not rename environment`,
        error instanceof Error ? error.message : gt`The environment name was not saved.`,
      );
      return;
    }
    navigation.goBack();
  };

  return (
    <View className="flex-1 gap-5 bg-sheet px-5 pt-5">
      <View className="gap-1.5">
        <Text className="text-sm text-foreground-muted">
          <T>Clear the name to use the environment's machine name.</T>
        </Text>
        <TextInput
          autoFocus
          autoCapitalize="words"
          autoCorrect={false}
          maxLength={40}
          placeholder={gt`Environment name`}
          value={label}
          editable={!saving && environment !== undefined}
          onChangeText={setLabel}
          onSubmitEditing={() => void save()}
          className="rounded-[14px] border border-input-border bg-input px-4 py-3 text-base text-foreground"
        />
      </View>
      <View className="flex-row gap-3">
        <Pressable
          className="min-h-[46px] flex-1 items-center justify-center rounded-[14px] border border-input-border bg-input active:opacity-70"
          disabled={saving}
          onPress={() => navigation.goBack()}
        >
          <Text className="font-t2-bold text-foreground">
            <T>Cancel</T>
          </Text>
        </Pressable>
        <Pressable
          className="min-h-[46px] flex-1 items-center justify-center rounded-[14px] bg-primary active:opacity-70 disabled:opacity-50"
          disabled={saving || environment === undefined}
          onPress={() => void save()}
        >
          {saving ? (
            <ActivityIndicator color="white" />
          ) : (
            <Text className="font-t2-bold text-primary-foreground">
              <T>Save</T>
            </Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}
