import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import { BranchNamingMode, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { ListChoiceRow as SettingsChoiceRow } from "../../../components/ui/ListChoiceRow";
import type { WorktreeTexts } from "../useWorktreeTexts";
import { SettingsSection } from "./SettingsSection";

const MODES = {
  static: {
    label: msg("Static prefix"),
    description: msg("Add your prefix to the generated branch name."),
  },
  semantic: {
    label: msg("Semantic prefix"),
    description: msg`Let the model choose ${{ examples: "feat/, fix/, refactor/" }}, or another prefix.`,
  },
  custom: {
    label: msg("Custom instructions"),
    description: msg("Generate the complete name with no added prefix or suffix."),
  },
} satisfies Record<BranchNamingMode, { label: string; description: string | Msg }>;

export function BranchNamingSettings(props: {
  mode: BranchNamingMode | null;
  texts: WorktreeTexts;
  /** Per setting, since a policy can lock one and leave the others to the user. */
  disabled: Readonly<Record<"mode" | "prefix" | "instructions", boolean>>;
  footer?: string | undefined;
  onChange: (patch: ServerSettingsPatch) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const prefix = props.texts.field("branchNamePrefix");
  const instructions = props.texts.field("branchNameInstructions");
  return (
    <SettingsSection
      title={gt`Worktree branch naming`}
      footer={props.footer}
      trailing={
        props.mode === null ? (
          <Text className="text-xs text-foreground-muted">
            <T>Mixed</T>
          </Text>
        ) : null
      }
    >
      {BranchNamingMode.literals.map((mode, index) => (
        <SettingsChoiceRow
          key={mode}
          label={m(MODES[mode].label)}
          description={m(MODES[mode].description)}
          selected={props.mode === mode}
          separated={index > 0}
          disabled={props.disabled.mode}
          onPress={() => props.onChange({ branchNamingMode: mode })}
        />
      ))}
      {props.mode === "static" ? (
        <View className="gap-2 px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            {gt`Use ${{ short: "t3" }} or ${{ slash: "t3/" }} for ${{ example: "t3/add-search" }}. Leave empty for no prefix.`}
          </Text>
          <AppTextInput
            accessibilityLabel={gt`Branch prefix`}
            onChangeText={prefix.setText}
            value={prefix.text}
            placeholder={prefix.mixed ? gt`Mixed` : gt`No prefix`}
            editable={!props.disabled.prefix}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
          />
        </View>
      ) : null}
      {props.mode === "custom" ? (
        <View className="gap-2 px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            <T>Append instructions to the naming prompt.</T>
          </Text>
          <AppTextInput
            accessibilityLabel={gt`Branch naming instructions`}
            onChangeText={instructions.setText}
            value={instructions.text}
            placeholder={
              instructions.mixed
                ? gt`Mixed. Enter instructions for all selected targets.`
                : gt`Use ${{ prefix: "julius/" }} followed by the issue ID and a short description.`
            }
            editable={!props.disabled.instructions}
            multiline
            autoCapitalize="sentences"
            className="min-h-24 rounded-xl px-3 py-2 text-base text-foreground"
          />
        </View>
      ) : null}
    </SettingsSection>
  );
}
