import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { useState } from "react";
import { useNavigation } from "react-nitro-navigation";
import type { StackNavigationProp } from "react-nitro-navigation";
import { ScrollView, ScrollViewContent, Text, TextInput, View } from "react-nitro-renderer";

import type { SettingsRoutes } from "../../routes.ts";
import { connectPairingUrl } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

function firstError(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
}

export function AddEnvironmentScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const [pairingUrl, setPairingUrl] = useState("");
  const [state, setState] = useState<{ readonly pairing: boolean; readonly error: string | null }>({
    pairing: false,
    error: null,
  });
  const canPair = pairingUrl.trim() !== "" && !state.pairing;

  const pair = () => {
    if (!canPair) return;
    dismissKeyboard();
    setState({ pairing: true, error: null });
    void runAtomCommand(appAtomRegistry, connectPairingUrl, pairingUrl.trim()).then((result) => {
      if (result._tag === "Success") navigation.goBack();
      else setState({ pairing: false, error: firstError(result.cause) });
    });
  };

  return (
    <ScrollView style={{ background: theme.screen }}>
      <ScrollViewContent
        layout={{
          paddingTop: 24,
          paddingBottom: 24,
          paddingLeft: 20,
          paddingRight: 20,
          gap: 16,
        }}
      >
        <Text fontSize={15} color={theme.secondary} numberOfLines={0}>
          On the machine running T3 Code, run t3 pair or open Settings → Connections, then paste the
          pairing link here.
        </Text>
        <View
          style={{ background: theme.groupedCard, cornerRadius: 16 }}
          layout={{ paddingLeft: 16, paddingRight: 16 }}
        >
          <TextInput
            defaultValue=""
            placeholder="https://…/pair#token=…"
            onTextChanged={(change) => setPairingUrl(change.text)}
            layout={{ height: 52 }}
          />
        </View>
        <Pressable
          onPress={pair}
          layout={{ height: 52, justifyContent: "center", alignItems: "center" }}
          style={{ background: canPair ? theme.primary : theme.groupedCard, cornerRadius: 26 }}
        >
          <Text
            fontSize={17}
            fontWeight="semibold"
            color={canPair ? theme.primaryForeground : theme.tertiary}
          >
            {state.pairing ? "Pairing…" : "Pair"}
          </Text>
        </Pressable>
        {state.error === null ? null : (
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {state.error}
          </Text>
        )}
      </ScrollViewContent>
    </ScrollView>
  );
}
