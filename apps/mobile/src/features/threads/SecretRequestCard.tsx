import {
  compatibleSavedSecrets,
  isSecretRequestCachedUnavailable,
  secretRequestAnswerInput,
  secretRequestCachedNotice,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestLink,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestReference,
  secretRequestSources,
  secretRequestValue,
  type SecretRequestItem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  effectiveSecretRequestPersistence,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type SavedSecretRequestListResult,
  type SavedSecretRequestSummary,
  type SecretProviderId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View, type ColorValue } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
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
const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const NO_SAVED_SECRETS: ReadonlyArray<SavedSecretRequestSummary> = [];
const NO_SAVED_SECRETS_ATOM = Atom.make<
  AsyncResult.AsyncResult<SavedSecretRequestListResult, unknown>
>(AsyncResult.initial(true)).pipe(Atom.withLabel("mobile-secret-request-card:no-saved-secrets"));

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
        {item.label} · {display.label}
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
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const persistence = effectiveSecretRequestPersistence({
    settings: config?.settings,
    override: config?.secretRequestPersistenceOverride,
  });
  const canReuse = persistence === "reuse" && config?.secretRequestCachedReuse === true;
  const savedResult = useAtomValue(
    canReuse
      ? serverEnvironment.savedSecretRequests({
          environmentId: props.environmentId,
          input: { threadId: item.threadId },
        })
      : NO_SAVED_SECRETS_ATOM,
  );
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  // A reference answers one value, so a card with fields is always typed.
  const sources =
    multiple || !canUseReferences
      ? NO_SOURCES
      : secretRequestSources(config, config?.settings.secretProviders ?? {}, m);
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [reference, setReference] = useState("");
  const [enteringNew, setEnteringNew] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const inputRefs = useRef<Array<SecretTextInputHandle | null>>([]);
  const savedSecrets = selectEnvironmentQueryData(savedResult)?.secrets ?? NO_SAVED_SECRETS;
  const compatibleSaved = canReuse ? compatibleSavedSecrets(item, savedSecrets) : NO_SAVED_SECRETS;
  const hasCached = item.cachedSecret !== undefined && canReuse;
  const showCachedChoice = hasCached && !enteringNew;
  const otherSaved =
    item.cachedSecret === undefined
      ? compatibleSaved
      : compatibleSaved.filter((entry) => entry.id !== item.cachedSecret!.id);

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    // iOS offers to save a masked field that leaves the screen with text in it as a login
    // password, so the card is emptied before it closes; a failed answer puts the values back.
    const typed = reply.type === "save" ? reply.values : values;
    setValues({});
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      setReference("");
      return;
    }
    setValues(typed);
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (isSecretRequestCachedUnavailable(failure)) {
        setEnteringNew(true);
      }
      setError(secretRequestFailureMessage(failure, m));
    }
  };
  const save = (typed: Readonly<Record<string, string>>) => {
    if (source === null) {
      void send({ type: "save", values: typed });
    } else if (secretRequestReference(source, reference) === undefined) {
      setError(source.invalidReferenceMessage);
    } else {
      void send({ type: "reference", source, reference });
    }
  };
  const canSave =
    source === null
      ? secretRequestAnswerInput(item, { type: "save", values }) !== null
      : reference.trim().length > 0;
  const link = secretRequestLink(item);

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-t3-bold text-base text-foreground" numberOfLines={1}>
          {item.label}
        </Text>
        {item.reason.trim() ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted" selectable>
            {item.reason}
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
      {showCachedChoice ? (
        <>
          <Text className="font-sans text-xs text-foreground-muted">
            {secretRequestCachedNotice(item.cachedSecret!, m)}
          </Text>
          {otherSaved.length > 0 ? (
            <View className="gap-1.5">
              <Text className="font-t3-medium text-xs text-foreground-muted">
                {gt`Other saved secrets`}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {otherSaved.map((entry) => (
                  <Chip
                    key={entry.id}
                    label={entry.label}
                    size="small"
                    disabled={submitting}
                    onPress={() => void send({ type: "use_cached", savedSecretId: entry.id })}
                  />
                ))}
              </View>
            </View>
          ) : null}
          {error !== null ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              className="font-sans text-sm text-danger-foreground"
            >
              {error}
            </Text>
          ) : null}
          <Button
            label={gt`Use saved secret`}
            tone="primary"
            fullWidth
            disabled={submitting}
            onPress={() => void send({ type: "use_cached", savedSecretId: item.cachedSecret!.id })}
          />
          <Button
            label={multiple ? gt`Enter new values` : gt`Enter new value`}
            tone="secondary"
            fullWidth
            disabled={submitting}
            onPress={() => {
              setEnteringNew(true);
              setError(null);
            }}
          />
        </>
      ) : (
        <>
          {!hasCached && compatibleSaved.length > 0 ? (
            <View className="gap-1.5">
              <Text className="font-t3-medium text-xs text-foreground-muted">
                {gt`Use a saved secret`}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {compatibleSaved.map((entry) => (
                  <Chip
                    key={entry.id}
                    label={entry.label}
                    size="small"
                    disabled={submitting}
                    onPress={() => void send({ type: "use_cached", savedSecretId: entry.id })}
                  />
                ))}
              </View>
            </View>
          ) : null}
          {sources.length > 0 ? (
            <View className="flex-row flex-wrap gap-2">
              <Chip
                label={gt({ context: "noun, enter the secret value directly" })`Value`}
                size="small"
                selected={source === null}
                disabled={submitting}
                onPress={() => {
                  setSourceId(null);
                  setError(null);
                }}
              />
              {sources.map((candidate) => (
                <Chip
                  key={candidate.id}
                  label={candidate.label}
                  size="small"
                  selected={candidate.id === source?.id}
                  disabled={submitting}
                  onPress={() => {
                    setSourceId(candidate.id);
                    setError(null);
                  }}
                />
              ))}
            </View>
          ) : null}
          {source === null ? (
            inputs.map((input, index) => {
              const last = index === inputs.length - 1;
              const field = (
                <SecretTextInput
                  key={input.key}
                  // A single input is labelled by the card title.
                  accessibilityLabel={multiple ? input.label : item.label}
                  secret={input.secret}
                  onMount={(handle) => {
                    inputRefs.current[index] = handle;
                  }}
                  placeholder={input.placeholder}
                  value={secretRequestValue(values, input.key)}
                  onChangeText={(value) =>
                    setValues((current) => ({ ...current, [input.key]: value }))
                  }
                  editable={!submitting}
                  returnKeyType={last ? "done" : "next"}
                  onSubmitEditing={(value) =>
                    last
                      ? save({ ...values, [input.key]: value })
                      : inputRefs.current[index + 1]?.focus()
                  }
                />
              );
              return multiple ? (
                <View key={input.key} className="gap-1.5">
                  <Text className="font-t3-medium text-sm text-foreground-muted">
                    {input.label}
                  </Text>
                  {field}
                </View>
              ) : (
                field
              );
            })
          ) : (
            <TextInput
              key={source.id}
              accessibilityLabel={gt`${{ label: item.label }} reference in ${{ source: source.label }}`}
              placeholder={source.referencePlaceholder}
              value={reference}
              onChangeText={(next) => {
                setReference(next);
                setError(null);
              }}
              editable={!submitting}
              autoCorrect={false}
              autoCapitalize="none"
              autoComplete="off"
              textContentType="none"
              importantForAutofill="no"
              spellCheck={false}
              returnKeyType="done"
              onSubmitEditing={() => save(values)}
            />
          )}
          {error !== null ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              className="font-sans text-sm text-danger-foreground"
            >
              {error}
            </Text>
          ) : null}
          <Button
            label={gt`Save securely`}
            tone="primary"
            fullWidth
            disabled={submitting || !canSave}
            onPress={() => save(values)}
          />
          {hasCached ? (
            <Button
              label={gt`Use saved instead`}
              tone="secondary"
              fullWidth
              disabled={submitting}
              onPress={() => {
                setEnteringNew(false);
                setError(null);
              }}
            />
          ) : null}
        </>
      )}
      <View className="flex-row items-center justify-between gap-2">
        <Pressable
          accessibilityRole="button"
          className="min-h-11 flex-1 flex-row items-center gap-1.5"
          onPress={() => Dialog.alert(item.label, secretRequestPrivacyNote(item, m, persistence))}
        >
          <SymbolView
            name={PRIVATE_SYMBOL}
            size={13}
            tintColor={props.iconColor}
            type="monochrome"
          />
          <Text className="flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
            {secretRequestPrivacyLabel(item, m, persistence)}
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
