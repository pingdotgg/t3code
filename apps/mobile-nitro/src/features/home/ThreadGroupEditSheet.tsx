import { useAtomValue } from "@effect/atom-react";
import { editedThreadGroup } from "@t3tools/client-runtime/thread-group-editor";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import { PROJECT_ICON_COLORS } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { TextInput, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { Button } from "../../ui/Button.tsx";
import { IconEditor } from "../../ui/IconEditor.tsx";
import { ProjectIconView } from "../../ui/ProjectFavicon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { editThreadGroup, threadGroupDraft } from "./threadGroupActions.ts";

export function ThreadGroupTint(props: {
  readonly color: ProjectIconColor;
  readonly heading?: boolean;
  readonly end: boolean;
  readonly inset?: number;
}) {
  const enabled = useAtomValue(preferencesAtom, (prefs) => prefs.sidebarThreadGroupTint);
  const theme = useTheme();
  const inset = props.inset ?? 8;
  return enabled ? (
    <View
      isUserInteractionEnabled={false}
      layout={{ position: "absolute", left: inset, right: inset, top: 0, bottom: 0 }}
      style={{
        background: PROJECT_ICON_COLORS[props.color] + (theme.appearance === "dark" ? "1a" : "14"),
        cornerRadius: props.heading || props.end ? 10 : 0,
        maskedCorners: [
          ...(props.heading ? (["topLeft", "topRight"] as const) : []),
          ...(props.end ? (["bottomLeft", "bottomRight"] as const) : []),
        ],
      }}
    />
  ) : null;
}

export function ThreadGroupEditSheet() {
  const group = useRoute().params as DetailRoutes["ThreadGroupEdit"];
  const navigation = useNavigation();
  const theme = useTheme();
  const m = useMessages();
  const [draft, setDraft] = useState(() => threadGroupDraft(group));
  const next = editedThreadGroup(draft);
  const inputStyle = { background: theme.inputBackground, cornerRadius: 12 };
  return (
    <ScrollPage lazy gap={14} paddingHorizontal={20} paddingTop={16} paddingBottom={32}>
      <View
        layout={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12 }}
        style={inputStyle}
      >
        {next?.icon ? <ProjectIconView icon={next.icon} size={28} /> : null}
        <TextInput
          layout={{ flex: 1, height: 48 }}
          placeholder={m(msg("Group name"))}
          defaultValue={draft.name}
          onTextChanged={({ text }) => setDraft({ ...draft, name: text })}
        />
      </View>
      <IconEditor draft={draft} onChange={(icon) => setDraft({ ...draft, ...icon })} />
      {draft.mode !== "lucide" || draft.iconName ? (
        <Button
          fullWidth
          tone="text"
          label={m(msg("Remove icon"))}
          onPress={() => setDraft({ ...draft, mode: "lucide", iconName: undefined })}
        />
      ) : null}
      <Button
        label={m(msg("Save"))}
        fullWidth
        disabled={!next}
        onPress={() => {
          if (!next) return;
          editThreadGroup(draft);
          navigation.goBack();
        }}
      />
      <Button label={m(msg("Cancel"))} tone="text" onPress={() => navigation.goBack()} />
    </ScrollPage>
  );
}
