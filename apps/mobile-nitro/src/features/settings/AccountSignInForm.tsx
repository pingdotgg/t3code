import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { SecureTextFieldView } from "app-t3uikit";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { signInToConnect } from "../../state/cloud.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SecureTextField } from "../../ui/SecureTextField.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Email and password sign-in. `onSignedIn` runs once the account is active on this device. */
export function AccountSignInForm(props: { readonly onSignedIn: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  // The password stays in the native field and this ref, never in rendered state.
  const password = useRef("");
  const passwordField = useRef<SecureTextFieldView | null>(null);
  const [email, setEmail] = useState("");
  const [hasPassword, setHasPassword] = useState(false);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const ready = email !== "" && hasPassword && !pending;

  const submit = async () => {
    if (!ready) return;
    setPending(true);
    setProblem(null);
    try {
      await signInToConnect({ email, password: password.current });
      password.current = "";
      passwordField.current?.clear();
      props.onSignedIn();
    } catch (error) {
      setProblem(errorDisplayMessage(error, m) ?? m(msg("Something went wrong. Try again.")));
    } finally {
      setPending(false);
    }
  };

  return (
    <ScrollPage
      gap={20}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <GroupedSection key="fields" separated {...(problem === null ? {} : { problem })}>
        <View key="email" layout={{ paddingHorizontal: 12 }}>
          <SecureTextField
            credential="username"
            placeholder={m(msg("Email"))}
            editable={!pending}
            onChangeText={(text) => setEmail(text.trim())}
            onSubmit={() => passwordField.current?.focusField()}
          />
        </View>
        <View key="password" layout={{ paddingHorizontal: 12 }}>
          <SecureTextField
            credential="password"
            placeholder={m(msg("Password"))}
            editable={!pending}
            onChangeText={(text) => {
              password.current = text;
              setHasPassword(text !== "");
            }}
            onSubmit={() => void submit()}
            onMount={(view) => {
              passwordField.current = view;
            }}
          />
        </View>
      </GroupedSection>
      <Button
        key="submit"
        label={pending ? m(msg("Signing in…")) : m(msg("Sign in"))}
        tone="primary"
        fullWidth
        disabled={!ready}
        onPress={() => void submit()}
      />
    </ScrollPage>
  );
}
