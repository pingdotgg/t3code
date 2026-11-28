import { useAtomValue } from "@effect/atom-react";
import { normalizeMessageAuthor } from "@t3tools/client-runtime/user-message";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../../state/preferences";
import { useAtomCommand } from "../../../state/use-atom-command";
import { parseTeamMemberNames } from "../../threads/messageAuthors";
import { SettingsSection } from "./SettingsSection";

const INPUT_CLASS_NAME =
  "min-h-11 rounded-xl border-continuous bg-card px-3 text-base text-foreground";

export function MessageAuthorSection() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(preferences)) return null;
  const name = preferences.value.messageAuthorName ?? "";
  const others = (preferences.value.teamMemberNames ?? []).join(", ");
  // Remounting on a stored change keeps the fields' drafts without syncing them in an effect.
  return <MessageAuthorFields key={`${name}\n${others}`} name={name} others={others} />;
}

function MessageAuthorFields(props: { readonly name: string; readonly others: string }) {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const [name, setName] = useState(props.name);
  const [others, setOthers] = useState(props.others);

  const saveName = () => {
    const normalized = normalizeMessageAuthor(name) ?? "";
    if (normalized === props.name) return;
    void savePreferences(
      normalized === "" ? { messageAuthorName: undefined } : { messageAuthorName: normalized },
    );
  };
  const saveOthers = () => {
    const names = parseTeamMemberNames(others);
    if (names.join(", ") === props.others) return;
    void savePreferences({ teamMemberNames: names });
  };

  return (
    <>
      <SettingsSection title={gt("Messages")}>
        <View className="gap-3 p-4">
          <View className="gap-1.5">
            <Text className="text-sm font-medium text-foreground">
              <T>Your name</T>
            </Text>
            <AppTextInput
              accessibilityLabel={gt("Your name")}
              autoCorrect={false}
              className={INPUT_CLASS_NAME}
              onBlur={saveName}
              onChangeText={setName}
              onSubmitEditing={saveName}
              // oxlint-disable-next-line t3code/no-untranslated-copy -- an example person name
              placeholder="Gerrit"
              returnKeyType="done"
              value={name}
            />
          </View>
          <View className="gap-1.5">
            <Text className="text-sm font-medium text-foreground">
              <T>Others on the team</T>
            </Text>
            <AppTextInput
              accessibilityLabel={gt("Others on the team")}
              autoCorrect={false}
              className={INPUT_CLASS_NAME}
              onBlur={saveOthers}
              onChangeText={setOthers}
              onSubmitEditing={saveOthers}
              // oxlint-disable-next-line t3code/no-untranslated-copy -- an example person name
              placeholder="Nils"
              returnKeyType="done"
              value={others}
            />
          </View>
        </View>
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Messages and recordings you send from this device carry your name, so agents know who is
          talking and everyone sees it under the message. The thread list groups threads by who
          wrote in them. Separate several names with commas.
        </T>
      </Text>
    </>
  );
}
