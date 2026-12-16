import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  localPasswordDestination,
  localPasswordError,
  localPasswordPending,
  type LocalPasswordDestination,
} from "@t3tools/client-runtime/secret-request";
import Constants from "expo-constants";
import { useGT, useMessages } from "gt-react-native";
import { useEffectEvent, useContext, useLayoutEffect, useRef, useState } from "react";
import { AppState, View, type TextInputInstance } from "react-native";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentSession } from "../../state/session";
import { environmentThreadShells, environmentThreads } from "../../state/threads";
import type { LocalPasswordInputProps } from "./LocalPasswordInput.types";

export function LocalPasswordInput(props: LocalPasswordInputProps) {
  // Pending physical-device validation of password association and app snapshots.
  return __DEV__ || Constants.expoConfig?.extra?.appVariant === "development" ? (
    <AvailableInput {...props} />
  ) : (
    props.children
  );
}

function AvailableInput({
  children,
  environmentId,
  item,
  enabled,
  onSend,
}: LocalPasswordInputProps) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const focused = useIsFocused();
  const connectionAtom = environmentSession.localPasswordConnectionAtom(environmentId);
  const shellAtom = environmentThreadShells.threadShellAtom(
    scopeThreadRef(environmentId, item.threadId),
  );
  const threadAtom = environmentThreads.stateAtom(environmentId, item.threadId);
  const pending = useAtomValue(threadAtom, (result) => localPasswordPending(item, result));
  const current = useAtomValue(connectionAtom);
  const shell = useAtomValue(shellAtom);
  const destination =
    pending && current
      ? localPasswordDestination(item, current.connection, current.session, shell)
      : null;
  const [review, setReview] = useState<string | null>(null);
  const key =
    current && destination && focused && enabled
      ? JSON.stringify([current.generation, destination.key])
      : null;
  if (review !== null && review !== key) setReview(null);
  if (!key || !destination || !current) {
    if (!enabled || !focused) return children;
    const insecure =
      current &&
      (!current.connection.httpBaseUrl.startsWith("https://") ||
        !current.connection.socketUrl.startsWith("wss://"));
    return (
      <>
        <AppText className="font-sans text-sm text-foreground-muted">
          {insecure
            ? gt`Password AutoFill needs a secure connection. Choose the T3 Connect route or HTTPS.`
            : gt`Password AutoFill is waiting for a verified session and a live request.`}
        </AppText>
        {children}
      </>
    );
  }
  if (review !== key)
    return (
      <>
        <Button
          label={gt`Use Password AutoFill`}
          icon={{ ios: "key.fill", android: "lock" }}
          tone="primary"
          fullWidth
          onPress={() => setReview(key)}
        />
        {children}
      </>
    );
  return (
    <PasswordReview
      key={key}
      destination={destination}
      onCancel={() => setReview(null)}
      onSend={(password) => {
        setReview(null);
        const live = registry.get(connectionAtom);
        if (
          !localPasswordPending(item, registry.get(threadAtom)) ||
          live?.generation !== current.generation ||
          localPasswordDestination(item, live.connection, live.session, registry.get(shellAtom))
            ?.key !== destination.key
        )
          return;
        onSend(password, live.generation);
      }}
    />
  );
}

export function PasswordReview({
  destination,
  onSend,
  onCancel,
}: {
  readonly destination: LocalPasswordDestination;
  readonly onSend: (password: string) => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [active, setActive] = useState(AppState.currentState === "active");
  const field = useRef<TextInputInstance>(null);
  const selected = useRef("");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closed = useRef(false);
  function clear() {
    closed.current = true;
    selected.current = "";
    field.current?.clear();
    setReady(false);
  }
  const abandon = useEffectEvent(() => {
    clear();
    onCancel();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Clear the native field on unmount or when iOS backgrounds the app.
  useLayoutEffect(() => {
    const input = field.current;
    closed.current = false;
    const subscription = AppState.addEventListener("change", (state) => {
      setActive(state === "active");
      // Face ID temporarily takes focus without abandoning the picker.
      if (state === "background") {
        abandon();
      }
    });
    return () => {
      subscription.remove();
      closed.current = true;
      selected.current = "";
      input?.clear();
    };
  }, []);
  return (
    <View className="gap-3">
      <AppText className="font-t3-medium text-sm text-foreground">
        {destination.label} · {destination.host} · {destination.route}
      </AppText>
      <AppText className="font-sans text-sm text-foreground-muted">
        {destination.environmentId} · {destination.threadTitle}
      </AppText>
      <AppText className="font-sans text-sm text-foreground-muted">{gt`This host receives the password and may store it.`}</AppText>
      <View>
        <AppTextInput
          ref={field}
          autoFocus
          secureTextEntry
          textContentType="password"
          autoCorrect={false}
          autoCapitalize="none"
          spellCheck={false}
          accessibilityLabel={gt`Password`}
          placeholder={gt`Choose a login above the keyboard`}
          returnKeyType="done"
          onChangeText={(value) => {
            if (closed.current) return;
            const problem = localPasswordError(value, m);
            setError(value ? problem : null);
            selected.current = problem === null ? value : "";
            setReady(problem === null);
          }}
        />
        {!active ? <View className="absolute inset-0 bg-card-alt" /> : null}
      </View>
      {error ? (
        <AppText accessibilityRole="alert" className="text-danger-foreground">
          {error}
        </AppText>
      ) : null}
      <Button
        label={gt`Send once`}
        disabled={!ready || !active}
        fullWidth
        onPress={() => {
          const password = selected.current;
          if (closed.current || !password || AppState.currentState !== "active") return;
          clear();
          onSend(password);
        }}
      />
      <Button
        label={gt`Cancel`}
        tone="text"
        onPress={() => {
          clear();
          onCancel();
        }}
      />
    </View>
  );
}
