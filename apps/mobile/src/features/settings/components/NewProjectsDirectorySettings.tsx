import { type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { T, useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef } from "react";
import { View } from "react-native";
import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { SettingsSection } from "./SettingsSection";

interface NewProjectsDirectorySettingsProps {
  value: string | null;
  disabled: boolean;
  footer?: string | undefined;
  onChange: (patch: ServerSettingsPatch) => void;
}

export function NewProjectsDirectorySettings(props: NewProjectsDirectorySettingsProps) {
  const gt = useGT();
  const draftRef = useRef<{ value: string; over: string | null } | null>(null);

  const flushDraft = useEffectEvent(() => {
    const draft = draftRef.current;
    draftRef.current = null;
    // Save even while disabled; the route queues behind pending writes and checks access.
    if (!draft || draft.over !== props.value) {
      return;
    }
    const trimmed = draft.value.trim();
    if (props.value !== null && trimmed === props.value) {
      return;
    }
    props.onChange({ newProjectsDirectory: trimmed });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves unsent new project folder drafts to server settings when the section unmounts
  useEffect(() => () => flushDraft(), []);

  return (
    <SettingsSection
      title={gt`New project folder`}
      footer={props.footer}
      trailing={
        props.value === null ? (
          <Text className="text-xs text-foreground-muted">
            <T>Mixed</T>
          </Text>
        ) : null
      }
    >
      <View className="gap-2 px-4 py-3">
        <Text className="text-sm text-foreground-muted">
          <T>
            Folder where new repositories created by name are stored, such as ~/code or D:\repos.
            Existing projects stay where they are. Leave empty to use the S3 home folder.
          </T>
        </Text>
        <AppTextInput
          key={props.value === null ? "mixed" : `v:${props.value}`}
          accessibilityLabel={gt`New project folder`}
          className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
          defaultValue={props.value ?? ""}
          placeholder={props.value === null ? gt`Mixed` : gt`Default`}
          editable={!props.disabled}
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={(text) => {
            draftRef.current = { value: text, over: props.value };
          }}
          onEndEditing={flushDraft}
        />
      </View>
    </SettingsSection>
  );
}
