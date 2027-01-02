import {
  isSecretRequestFilled,
  pickedSecretSources,
  secretRequestAnswerInput,
  secretRequestDisplay,
  secretRequestInputs,
  secretRequestInvalidReference,
  secretRequestLink,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestProblem,
  secretRequestSource,
  secretRequestText,
  configuredSecretSources,
  secretRequestValue,
  supportsSecretRequestReferences,
  type SecretRequestDraft,
  type SecretRequestInput,
  type SecretRequestItem,
  type SecretRequestProblem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  POP_DIRECTIONAL_ISOLATE,
  textDirection,
  textDirectionIsolate,
  withTextDirectionMark,
} from "@t3tools/shared/textDirection";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import type { SecretTextInputHandle } from "../../components/ui/SecretTextInput.types";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";

const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };
const PRIVATE_SYMBOL: AppSymbolName = { ios: "checkmark.shield", android: "lock" };
type FillSecret = (value: string, consume: () => boolean) => boolean;
const pendingRequests = new Map<string, Set<FillSecret>>();

/** Web's paste fill: the newest pending card in the thread with an empty secret field takes the key. */
export function fillPendingSecretRequest(
  environmentId: EnvironmentId,
  threadId: string,
  value: string,
  /** Takes the key out of the draft; false leaves the field empty. */
  consume: () => boolean,
) {
  const requests = pendingRequests.get(`${environmentId}\u0000${threadId}`);
  return requests ? [...requests].reverse().some((fill) => fill(value, consume)) : false;
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};

export function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "secret_request") return null;
  const display = secretRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    return (
      <PendingSecretRequestForm
        environmentId={props.environmentId}
        item={item}
        iconColor={props.iconColor}
      />
    );
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? LOCK_SYMBOL
      : display.outcome === "saved"
        ? "checkmark"
        : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {`${textDirectionIsolate(item.label)}${item.label}${POP_DIRECTIONAL_ISOLATE} · ${display.label}`}
      </Text>
    </View>
  );
}

function PendingSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const inputs = secretRequestInputs(item, m);
  const multiple = item.fields !== undefined;
  const configAtom = serverEnvironment.configValueAtom(props.environmentId);
  const supportsReferences = useAtomValue(configAtom, (config) =>
    supportsSecretRequestReferences(config, item),
  );
  const secretProviders = useAtomValue(
    configAtom,
    (config) => config?.settings.secretProviders ?? EMPTY_SECRET_PROVIDERS,
  );
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const sources =
    canUseReferences && supportsReferences
      ? configuredSecretSources(secretProviders, m)
      : NO_SOURCES;
  const [picked, setPicked] = useState<Readonly<Record<string, SecretProviderId | null>>>({});
  const [values, renderValues] = useState<Readonly<Record<string, string>>>({});
  // Two pastes, or typing and a paste, can share a frame; the later one must see the earlier one.
  const latestValues = useRef(values);
  const setValues = (next: typeof values) => {
    latestValues.current = next;
    renderValues(next);
  };
  const [references, setReferences] = useState<Readonly<Record<string, string>>>({});
  const draft: SecretRequestDraft = {
    values,
    sources: pickedSecretSources(picked, sources),
    references,
  };
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<SecretRequestProblem | null>(null);
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const inputRefs = useRef<Array<SecretTextInputHandle | null>>([]);
  const fill = useEffectEvent((value: string, consume: () => boolean) => {
    if (inFlight.current) return false;
    const input = inputs.find(
      (candidate) =>
        candidate.secret &&
        secretRequestSource(draft, candidate) === null &&
        !secretRequestValue(latestValues.current, candidate.key).trim(),
    );
    if (!input) return false;
    if (consume()) {
      setError(null);
      setValues({ ...latestValues.current, [input.key]: value });
    }
    return true;
  });
  const requestKey = `${props.environmentId}\u0000${item.threadId}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the mounted request as a paste target for this thread
  useEffect(() => {
    const requests = pendingRequests.get(requestKey) ?? new Set<FillSecret>();
    const take: FillSecret = (value, consume) => fill(value, consume);
    pendingRequests.set(requestKey, requests.add(take));
    return () => {
      requests.delete(take);
      if (!requests.size) pendingRequests.delete(requestKey);
    };
  }, [requestKey]);

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    // iOS offers to save a masked field that leaves the screen with text in it as a login
    // password, so the card is emptied before it closes; a failed answer puts the values back.
    const typed = reply.type === "save" ? reply.values : values;
    if (reply.type === "save") setReferences(reply.references ?? {});
    setValues({});
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      setReferences({});
      return;
    }
    setValues(typed);
    if (!isAtomCommandInterrupted(result)) {
      setError(secretRequestProblem(squashAtomCommandFailure(result), inputs, m));
    }
  };
  const save = (current: SecretRequestDraft) => {
    const invalid = isSecretRequestFilled(current, inputs)
      ? secretRequestInvalidReference(current, inputs)
      : null;
    if (invalid !== null) setError(invalid);
    else void send({ type: "save", ...current });
  };
  const canSave = isSecretRequestFilled(draft, inputs);
  const link = secretRequestLink(item);
  const errorText =
    error === null ? null : (
      <Text
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        className="font-sans text-sm text-danger-foreground"
      >
        {error.message}
      </Text>
    );
  const pick = (key: string, id: SecretProviderId | null) => {
    setPicked((current) => ({ ...current, [key]: id }));
    setError(null);
  };
  const sourceChips = (input: SecretRequestInput, source: SecretRequestSource | null) =>
    input.secret && sources.length > 0 ? (
      <View className="flex-row flex-wrap gap-2">
        <Chip
          label={gt({ context: "noun, enter the secret value directly" })`Value`}
          size="small"
          selected={source === null}
          disabled={submitting}
          onPress={() => pick(input.key, null)}
        />
        {sources.map((candidate) => (
          <Chip
            key={candidate.id}
            label={candidate.label}
            size="small"
            selected={candidate.id === source?.id}
            disabled={submitting}
            onPress={() => pick(input.key, candidate.id)}
          />
        ))}
      </View>
    ) : null;

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text
          className="font-t3-bold text-base text-foreground"
          numberOfLines={1}
          style={{ writingDirection: textDirection(item.label) }}
        >
          {withTextDirectionMark(item.label)}
        </Text>
        {item.reason.trim() ? (
          <Text
            className="font-sans text-sm leading-5 text-foreground-muted"
            selectable
            style={{ writingDirection: textDirection(item.reason) }}
          >
            {withTextDirectionMark(item.reason)}
          </Text>
        ) : null}
      </View>
      {link !== null ? (
        <View className="gap-1.5">
          <Button
            label={gt`Open ${{ host: link.host }}`}
            tone="secondary"
            fullWidth
            onPress={() => void tryOpenExternalUrl(link.href, "secret-request")}
          />
          {/* A link found in the reason is already shown there. */}
          {item.url !== undefined ? (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {item.url}
            </Text>
          ) : null}
        </View>
      ) : null}
      {inputs.map((input, index) => {
        const last = index === inputs.length - 1;
        const reference = secretRequestSource(draft, input);
        // Remounts with the source, so a value that was shown comes back masked.
        const key = `${input.key}\u0000${reference?.id ?? ""}`;
        // A single input is labelled by the card title.
        const label = multiple ? input.label : item.label;
        const field = (
          <SecretTextInput
            key={key}
            accessibilityLabel={
              reference === null
                ? label
                : gt`${{ label }} reference in ${{ source: reference.label }}`
            }
            secret={input.secret && reference === null}
            onMount={(handle) => {
              inputRefs.current[index] = handle;
            }}
            placeholder={reference?.referencePlaceholder ?? input.placeholder}
            value={secretRequestText(draft, input)}
            onChangeText={(value) => {
              if (reference === null) {
                setValues({ ...latestValues.current, [input.key]: value });
              } else {
                setReferences((current) => ({ ...current, [input.key]: value }));
                setError(null);
              }
            }}
            editable={!submitting}
            returnKeyType={last ? "done" : "next"}
            onSubmitEditing={(value) => {
              if (!last) inputRefs.current[index + 1]?.focus();
              else if (reference === null) {
                save({ ...draft, values: { ...values, [input.key]: value } });
              } else save({ ...draft, references: { ...references, [input.key]: value } });
            }}
          />
        );
        return (
          <View key={input.key} className="gap-1.5">
            <View className="flex-row flex-wrap items-center justify-between gap-2">
              {multiple ? (
                <Text
                  className="shrink font-t3-medium text-sm text-foreground-muted"
                  style={{ writingDirection: input.labelDirection }}
                >
                  {withTextDirectionMark(input.label, input.labelDirection)}
                </Text>
              ) : null}
              {sourceChips(input, reference)}
            </View>
            {field}
            {error?.key === input.key ? errorText : null}
          </View>
        );
      })}
      {error?.key === undefined ? errorText : null}
      <Button
        label={gt`Save securely`}
        tone="primary"
        fullWidth
        disabled={submitting || !canSave}
        onPress={() => save(draft)}
      />
      <View className="flex-row items-center justify-between gap-2">
        <Pressable
          accessibilityRole="button"
          className="min-h-11 flex-1 flex-row items-center gap-1.5"
          onPress={() =>
            Dialog.alert(withTextDirectionMark(item.label), secretRequestPrivacyNote(item, m))
          }
        >
          <SymbolView
            name={PRIVATE_SYMBOL}
            size={13}
            tintColor={props.iconColor}
            type="monochrome"
          />
          <Text className="flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
            {secretRequestPrivacyLabel(item, m)}
          </Text>
        </Pressable>
        <Button
          label={gt({ context: "verb, refuses the secret request" })`Decline`}
          tone="text"
          disabled={submitting}
          onPress={() => void send({ type: "decline" })}
        />
      </View>
    </View>
  );
}
