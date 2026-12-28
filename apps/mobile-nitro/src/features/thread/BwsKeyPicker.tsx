import { useAtomValue } from "@effect/atom-react";
import { bwsPickerKey, showBwsVerification } from "@t3tools/client-runtime/state/bws";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { bwsClient } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { RequestField } from "./RequestCards.tsx";

export function BwsKeyPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly provider: SecretProviderId;
  readonly reference: string;
  readonly suggestion: string;
  readonly disabled: boolean;
  readonly onSelect: (reference: string, key: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [query, setQuery] = useState("");
  const [guidance, setGuidance] = useState("");
  const [verifying, setVerifying] = useState(false);
  const pending = useRef<AbortController | null>(null);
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
  const loading = result.waiting || result._tag === "Initial";
  const disabled = props.disabled || verifying;
  const verifyKey = async () => {
    if (key === undefined || pending.current !== null) return;
    const controller = new AbortController();
    pending.current = controller;
    setVerifying(true);
    const response = await runAtomCommand(
      appAtomRegistry,
      bwsClient.verify,
      { environmentId, input: { key, provider } },
      { signal: controller.signal, reportFailure: false },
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
          ? (response.value.guidance ?? m(msg("That key is not available in Bitwarden.")))
          : m(msg("Could not verify this key. Try again.")),
      );
    }
  };
  if (props.reference)
    return (
      <View layout={{ gap: 6 }}>
        <Text fontSize={13} color={theme.foreground}>
          {props.reference}
        </Text>
        <Button
          compact
          label={m(msg("Edit"))}
          disabled={disabled}
          onPress={() => props.onSelect("", "")}
        />
      </View>
    );
  return (
    <View layout={{ gap: 6 }}>
      <RequestField
        placeholder={m(msg("Search Bitwarden keys and notes"))}
        editable={!disabled}
        onChange={(text) => {
          setQuery(text.slice(0, 256));
          setGuidance("");
        }}
      />
      {data?.keys.length ? (
        data.keys.slice(0, 8).map((item) => (
          <View key={item.reference} layout={{ gap: 2 }}>
            <Button
              label={item.key}
              icon={item.reference === props.reference ? "check" : "lock"}
              compact
              disabled={disabled}
              onPress={() => {
                setGuidance("");
                setQuery("");
                props.onSelect(item.reference, item.key);
              }}
            />
            {item.note ? (
              <Text fontSize={13} color={theme.muted}>
                {item.note}
              </Text>
            ) : null}
          </View>
        ))
      ) : (
        <Text fontSize={13} color={theme.muted}>
          {loading
            ? m(msg("Loading Bitwarden keys…"))
            : (data?.error ??
              (result._tag === "Failure"
                ? m(msg("Could not load Bitwarden keys."))
                : m(msg("No matching Bitwarden keys."))))}
        </Text>
      )}
      {key !== undefined &&
      props.reference !== `bws://${key}` &&
      showBwsVerification(guidance, loading, data?.keys.length) ? (
        <View layout={{ gap: 6 }}>
          <Text fontSize={13} color={theme.muted}>
            {guidance ||
              m(msg`Create ${{ key }} in Bitwarden Secrets Manager, then verify it here.`)}
          </Text>
          <Button
            label={verifying ? m(msg("Verifying…")) : m(msg("Verify in BWS"))}
            disabled={disabled}
            onPress={() => void verifyKey()}
          />
        </View>
      ) : null}
    </View>
  );
}
