import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { editedThreadGroup } from "@t3tools/client-runtime/thread-group-editor";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ICON_EDITOR_INPUT, IconEditor } from "../../components/IconEditor";
import { ProjectIconView } from "../../components/ProjectFavicon";
import { AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { mobilePreferencesAtom } from "../../state/preferences";
import { THREAD_LIST_GROUP_INSETS } from "./thread-list-row-appearance";
import { editThreadGroup, threadGroupDraft } from "./threadGroupActions";

export function ThreadGroupTint(props: {
  readonly color: ProjectIconColor;
  readonly heading?: boolean;
  readonly end: boolean;
}) {
  const { colorScheme } = useControlTheme();
  const enabled = useAtomValue(
    mobilePreferencesAtom,
    (prefs) => AsyncResult.isSuccess(prefs) && prefs.value.sidebarThreadGroupTint === true,
  );
  return enabled ? (
    <View
      pointerEvents="none"
      className="absolute inset-y-0"
      style={{
        opacity: colorScheme === "dark" ? 0.1 : 0.08,
        left: 8 - THREAD_LIST_GROUP_INSETS.marginLeft,
        right: props.heading ? 8 : 8 - THREAD_LIST_GROUP_INSETS.marginLeft,
        backgroundColor: PROJECT_ICON_COLORS[props.color],
        borderTopLeftRadius: props.heading ? 10 : 0,
        borderTopRightRadius: props.heading ? 10 : 0,
        borderBottomLeftRadius: props.end ? 10 : 0,
        borderBottomRightRadius: props.end ? 10 : 0,
      }}
    />
  ) : null;
}

export function ThreadGroupEditSheet({ route }: StaticScreenProps<ThreadGroup>) {
  const group = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [draft, setDraft] = useState(() => threadGroupDraft(group));
  const next = editedThreadGroup(draft);
  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      header={
        <SheetHeader
          title={gt`Edit group`}
          onCancel={() => navigation.goBack()}
          confirm={{
            label: gt`Save`,
            disabled: !next,
            onPress: () => {
              if (!next) return;
              editThreadGroup(draft, m);
              navigation.goBack();
            },
          }}
        />
      }
      footer={
        draft.mode !== "lucide" || draft.iconName ? (
          <Button
            fullWidth
            tone="text"
            label={gt`Remove icon`}
            onPress={() => setDraft({ ...draft, mode: "lucide", iconName: undefined })}
          />
        ) : null
      }
    >
      <View className="flex-row items-center gap-3">
        {next?.icon ? <ProjectIconView icon={next.icon} size={28} /> : null}
        <AppTextInput
          className={`${ICON_EDITOR_INPUT} flex-1`}
          accessibilityLabel={gt`Group name`}
          placeholder={gt`Group name`}
          maxLength={80}
          value={draft.name}
          onChangeText={(name) => setDraft({ ...draft, name })}
        />
      </View>
      <IconEditor draft={draft} onChange={(icon) => setDraft({ ...draft, ...icon })} />
    </FitSheet>
  );
}
