import { useGT } from "gt-react-native";
import type { EnvironmentId, ServerSettingsPatch } from "@t3tools/contracts";
import {
  checkHiddenThreadTag,
  type HiddenThreadTagChange,
  hiddenThreadTagsUnion,
  normalizeHiddenThreadTags,
  planHiddenThreadTagWrites,
} from "@t3tools/client-runtime/state/hidden-thread-tags";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { IconButton } from "../../../components/ui/IconButton";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import type { ScopedMobileSettingsTarget } from "../settings-scoped-server";
import { uniformMobileSetting } from "../settings-scoped-server";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

/**
 * The tag filter of the selected environments: the switch and the tags it hides. Each
 * environment keeps its own list, so a change only adds or removes the one tag there.
 */
export function HiddenThreadTagsSection(props: {
  readonly targets: readonly ScopedMobileSettingsTarget[];
  readonly disabled: boolean;
  readonly onWrite: (
    writes: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly patch: ServerSettingsPatch;
    }>,
  ) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const tagTargets = props.targets.map((target) => ({
    environmentId: target.environment.environmentId,
    label: target.environment.label,
    settings: target.settings,
  }));
  const tags = hiddenThreadTagsUnion(tagTargets);
  const change = (next: HiddenThreadTagChange) => {
    const writes = planHiddenThreadTagWrites(tagTargets, next);
    if (writes.length > 0) props.onWrite(writes);
  };
  const add = () => {
    const checked = checkHiddenThreadTag(draft, tags);
    switch (checked._tag) {
      case "empty":
        return;
      case "invalid":
        setProblem(gt("A tag is one line of up to 64 characters."));
        return;
      case "duplicate":
        setProblem(gt("{tag} is already in the list.", { tag: checked.tag }));
        return;
      case "valid":
        setProblem(null);
        setDraft("");
        change({ type: "add", tag: checked.tag });
    }
  };
  const environmentsWith = (tag: string) =>
    tagTargets.filter((target) =>
      normalizeHiddenThreadTags(target.settings.hiddenThreadTags).includes(tag),
    );

  return (
    <SettingsSection
      title={gt("Tag filter")}
      footer={gt(
        "Threads with these tags do not appear in thread lists. Agents add tags when they start background threads.",
      )}
    >
      <SettingsSwitchRow
        icon="eye.slash"
        label={gt("Hide tagged threads")}
        value={uniformMobileSetting(props.targets, "hideTaggedThreads")}
        disabled={props.disabled}
        onValueChange={(hide) => change({ type: "hide", hide })}
      />
      {tags.map((tag) => {
        const owners = environmentsWith(tag);
        return (
          <View key={tag} className="border-t border-border-subtle">
            <ListRowLayout
              icon="tag"
              label={tag}
              {...(owners.length < tagTargets.length
                ? {
                    description: gt("Only on {environments}", {
                      environments: owners.map((owner) => owner.label).join(", "),
                    }),
                  }
                : {})}
              accessory={
                <IconButton
                  icon="xmark.circle.fill"
                  accessibilityLabel={gt("Remove tag {tag}", { tag })}
                  disabled={props.disabled}
                  onPress={() => change({ type: "remove", tag })}
                />
              }
            />
          </View>
        );
      })}
      <View className="gap-2 border-t border-border-subtle px-4 py-3">
        <View className="flex-row items-center gap-2">
          <AppTextInput
            accessibilityLabel={gt("Tag to hide")}
            value={draft}
            onChangeText={(text) => {
              setDraft(text);
              setProblem(null);
            }}
            placeholder={gt("Add a tag, such as {example}", { example: "studio" })}
            editable={!props.disabled}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="done"
            submitBehavior="submit"
            onSubmitEditing={add}
            className="min-h-10 flex-1 rounded-xl px-3 py-2 text-base text-foreground"
          />
          <Button
            label={gt("Add", { $context: "add a tag" })}
            accessibilityLabel={gt("Add tag")}
            icon="plus"
            size="compact"
            disabled={props.disabled || draft.trim() === ""}
            onPress={add}
          />
        </View>
        {problem !== null ? (
          <Text accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
            {problem}
          </Text>
        ) : null}
      </View>
    </SettingsSection>
  );
}
