import { useSSO } from "@clerk/expo";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";

/**
 * AuthView's Google button uses Android Credential Manager. On phones with many
 * Google accounts its account picker can die with TransactionTooLargeException
 * before reporting anything back, so the button silently does nothing. The
 * browser OAuth flow never touches Credential Manager.
 */
export function GoogleBrowserSignIn() {
  const gt = useGT();
  const { startSSOFlow } = useSSO();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signIn = () => {
    setPending(true);
    setError(null);
    void signInWithGoogleInBrowser(startSSOFlow).then(
      (outcome) => {
        setPending(false);
        if (outcome === "incomplete") {
          setError(gt`Google sign-in needs another step. Use the sign-in form above.`);
        }
      },
      (cause: unknown) => {
        setPending(false);
        setError(cause instanceof Error ? cause.message : gt`Try again.`);
      },
    );
  };

  return (
    <View className="border-t border-border-subtle">
      <ListActionRow
        icon="safari"
        label={gt`Continue with Google in browser`}
        description={gt`Use this if the Google button does nothing.`}
        loading={pending}
        onPress={signIn}
      />
      {error ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

async function signInWithGoogleInBrowser(startSSOFlow: ReturnType<typeof useSSO>["startSSOFlow"]) {
  const { createdSessionId, setActive, authSessionResult } = await startSSOFlow({
    strategy: "oauth_google",
  });
  if (createdSessionId && setActive) {
    await setActive({ session: createdSessionId });
    return "signed-in";
  }
  // A closed browser is a cancel; a completed one without a session still owes a step (MFA, sign-up fields).
  return authSessionResult?.type === "success" ? "incomplete" : "cancelled";
}
