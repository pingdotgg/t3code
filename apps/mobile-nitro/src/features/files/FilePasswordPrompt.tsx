import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { promptSecret } from "../../ui/uikit.ts";

/**
 * apps/mobile's FilePasswordPrompt: unlocks an encrypted PDF or ZIP archive using the native
 * secure alert prompt (Starlight's inline TextInput does not mask passwords).
 */
export function FilePasswordPrompt(props: {
  readonly incorrect: boolean;
  readonly onSubmit: (password: string) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const openPrompt = () => {
    void promptSecret({
      title: m(msg("File password")),
      message: props.incorrect
        ? m(msg("Incorrect password. Try again."))
        : m(msg("This file requires a password.")),
      placeholder: m(msg("File password")),
      confirmText: m(msg("Unlock")),
    }).then((value) => {
      if (value !== undefined && value.length > 0) props.onSubmit(value);
    });
  };
  return (
    <View
      layout={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: 24,
        paddingRight: 24,
      }}
    >
      <View layout={{ width: "100%", maxWidth: 340, gap: 14 }}>
        <Text
          fontSize={14}
          color={props.incorrect ? theme.danger : theme.foreground}
          textAlign="center"
          numberOfLines={0}
        >
          {props.incorrect
            ? m(msg("Incorrect password. Try again."))
            : m(msg("This file requires a password."))}
        </Text>
        <Button
          label={m(msg("Unlock"))}
          icon="lock"
          tone="primary"
          fullWidth
          onPress={openPrompt}
        />
      </View>
    </View>
  );
}
