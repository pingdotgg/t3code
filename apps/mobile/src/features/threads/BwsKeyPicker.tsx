import { useAtomValue } from "@effect/atom-react";
import { bwsPickerKey, showBwsVerification } from "@t3tools/client-runtime/state/bws";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { bwsClient } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function BwsKeyPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly provider: SecretProviderId;
  readonly reference: string;
  readonly suggestion: string;
  readonly disabled: boolean;
  readonly onSelect: (reference: string, key: string) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [guidance, setGuidance] = useState("");
  const [verifying, setVerifying] = useState(false);
  const pending = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel verification when the picker unmounts
  useEffect(() => () => pending.current?.abort(), []);
  const key = bwsPickerKey(query, props.suggestion);
  const { environmentId, provider } = props;
  const result = useAtomValue(
    bwsClient.keys({
      environmentId,
      input: { provider, q: (bwsPickerKey(query) ?? query).trim() },
    }),
  );
  const data = AsyncResult.getOrElse(result, () => null);
  const verify = useAtomCommand(bwsClient.verify, { reportFailure: false });
  const loading = result.waiting || result._tag === "Initial";
  const disabled = props.disabled || verifying;
  const verifyKey = async () => {
    if (key === undefined || pending.current !== null) return;
    const controller = new AbortController();
    pending.current = controller;
    setVerifying(true);
    const response = await verify(
      { environmentId, input: { key, provider } },
      { signal: controller.signal },
    );
    if (controller.signal.aborted) return;
    pending.current = null;
    setVerifying(false);
    if (response._tag === "Success" && response.value.exists) {
      setQuery("");
      props.onSelect(response.value.reference, response.value.key);
      setGuidance("");
    } else {
      setGuidance(
        response._tag === "Success"
          ? (response.value.guidance ?? gt`That key is not available in Bitwarden.`)
          : gt`Could not verify this key. Try again.`,
      );
    }
  };
  if (props.reference)
    return (
      <View className="flex-row items-center gap-2">
        <Text className="flex-1 font-t3-mono text-sm" numberOfLines={1}>
          {props.reference}
        </Text>
        <Button label={gt`Edit`} disabled={disabled} onPress={() => props.onSelect("", "")} />
      </View>
    );
  return (
    <View className="gap-2">
      <TextInput
        accessibilityLabel={gt`Bitwarden key`}
        placeholder={gt`Search Bitwarden keys and notes`}
        value={query}
        onChangeText={(next) => {
          setQuery(next);
          setGuidance("");
        }}
        editable={!disabled}
        maxLength={256}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
      />
      {data?.keys.length ? (
        data.keys.slice(0, 8).map((item) => (
          <Pressable
            key={item.reference}
            accessibilityRole="button"
            accessibilityState={{ selected: item.reference === props.reference, disabled }}
            disabled={disabled}
            className="min-h-11 justify-center rounded-md border border-border px-3 py-2"
            onPress={() => {
              setGuidance("");
              setQuery("");
              props.onSelect(item.reference, item.key);
            }}
          >
            <Text className="font-t3-mono text-sm">{item.key}</Text>
            {item.note ? <Text className="text-sm text-foreground-muted">{item.note}</Text> : null}
          </Pressable>
        ))
      ) : (
        <Text className="text-sm text-foreground-muted">
          {loading
            ? gt`Loading Bitwarden keys…`
            : (data?.error ??
              (result._tag === "Failure"
                ? gt`Could not load Bitwarden keys.`
                : gt`No matching Bitwarden keys.`))}
        </Text>
      )}
      {key !== undefined &&
      props.reference !== `bws://${key}` &&
      showBwsVerification(guidance, loading, data?.keys.length) ? (
        <View className="gap-2 rounded-md border border-border p-3">
          <Text className="text-sm text-foreground-muted" accessibilityLiveRegion="polite">
            {guidance || gt`Create ${{ key }} in Bitwarden Secrets Manager, then verify it here.`}
          </Text>
          <Button
            label={verifying ? gt`Verifying…` : gt`Verify in BWS`}
            disabled={disabled}
            onPress={() => void verifyKey()}
          />
        </View>
      ) : null}
    </View>
  );
}
