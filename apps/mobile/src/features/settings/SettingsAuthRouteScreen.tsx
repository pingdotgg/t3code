import { Button } from "../../components/ui/Button";
import * as Linking from "expo-linking";
import * as AuthSession from "expo-auth-session";
import { useGT } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";
import { useMobileCloudAuth } from "../cloud/useMobileCloudAuth";
import { CoveConnectProfilePage } from "../cloud/CoveConnectProfilePage";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAuthRouteScreen() {
  const { isLoaded, isSignedIn, user, signIn, signOut } = useMobileCloudAuth();
  const navigation = useNavigation();
  const gt = useGT();
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(isSignedIn === true);
  if (isSignedIn && !hasBeenSignedIn) setHasBeenSignedIn(true);

  // Pop back when the user signs out from the profile page
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when OIDC session reports a sign-out from the profile page
  useEffect(() => {
    if (hasBeenSignedIn && isLoaded && isSignedIn === false) {
      navigation.goBack();
    }
  }, [hasBeenSignedIn, isLoaded, isSignedIn, navigation]);

  if (!isLoaded) return null;

  return (
    <SettingsScreen title={gt("Account")}>
      {!isSignedIn ? (
        <ControlPlaneSignIn signIn={signIn} />
      ) : (
        <View className="flex-1">
          {user?.email ? (
            <Text className="px-6 pt-3 pb-1 text-sm text-foreground-muted">{user.email}</Text>
          ) : null}
          <CoveConnectProfilePage />
          <View className="px-6 py-4">
            <Button label={gt("Sign out")} tone="danger" fullWidth onPress={() => void signOut()} />
          </View>
        </View>
      )}
    </SettingsScreen>
  );
}

function ControlPlaneSignIn({
  signIn,
}: {
  signIn: ReturnType<typeof useMobileCloudAuth>["signIn"];
}) {
  const gt = useGT();
  const [address, setAddress] = useState(() => resolveCloudPublicConfig().relay.url ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function submit() {
    if (busy || !normalizeSecureRelayUrl(address)) return;
    setBusy(true);
    setError(false);
    try {
      await signIn(
        AuthSession.makeRedirectUri({ scheme: Linking.createURL("/").split(":")[0] }),
        address,
      );
    } catch {
      setError(true);
    }
    setBusy(false);
  }
  return (
    <View className="flex-1 gap-3 px-5 pt-4">
      <Text className="text-sm font-t3-medium text-foreground">{gt("Control panel address")}</Text>
      <AppTextInput
        accessibilityLabel={gt("Control panel address")}
        placeholder="https://cp.example.com"
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        value={address}
        onChangeText={(next) => {
          setAddress(next);
          setError(false);
        }}
        editable={!busy}
        onSubmitEditing={submit}
      />
      {address.trim().length > 0 && !normalizeSecureRelayUrl(address) && (
        <Text className="text-xs text-foreground-muted">
          {gt("Enter an HTTPS address, or use HTTP on localhost.")}
        </Text>
      )}
      {error && (
        <Text accessibilityRole="alert" className="text-xs text-destructive">
          {gt("Could not start sign-in. Check the control panel address and try again.")}
        </Text>
      )}
      <Button
        label={gt("Sign in")}
        tone="primary"
        fullWidth
        loading={busy}
        disabled={!normalizeSecureRelayUrl(address)}
        onPress={submit}
      />
    </View>
  );
}
