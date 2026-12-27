import { useAtomValue } from "@effect/atom-react";
import {
  configuredSecretSources,
  defaultSecretSource,
  bwsReferencePrivacyNote,
  detectPastedSecret,
  pastedSecretNameProblem,
  pastedSecretReference,
  secretRequestFailureMessage,
  secretRequestPrivacyNote,
  secretRequestReference,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { Sheet } from "../../components/ui/Sheet";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { BwsKeyPicker } from "./BwsKeyPicker";
import { useAtomCommand } from "../../state/use-atom-command";

const EXAMPLE_KEY_NAME = "API_KEY";
const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};

/** Saves a key out of chat and hands back the reference the message carries instead. */
export function ComposerAddSecretSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly takenNames: readonly string[];
  readonly onAdded: (reference: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const storeKey = useAtomCommand(serverEnvironment.storePastedSecret, {
    label: "store composer secret",
    // Failure causes can contain the key.
    reportFailure: false,
    reportDefect: false,
  });
  const configAtom = serverEnvironment.configValueAtom(props.environmentId);
  const supportsReferences = useAtomValue(
    configAtom,
    (config) =>
      hasFeatureFlag(config, "secretProviders") && config?.pastedSecretReferences === true,
  );
  const secretProviders = useAtomValue(
    configAtom,
    (config) => config?.settings.secretProviders ?? EMPTY_SECRET_PROVIDERS,
  );
  // The server reads a reference only for this scope; without it the sheet is typed.
  const canUseReferences = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const sources =
    canUseReferences && supportsReferences
      ? configuredSecretSources(secretProviders, m)
      : NO_SOURCES;
  const [sourceId, setSourceId] = useState<SecretProviderId | null>();
  const source =
    sources.find(
      (candidate) =>
        candidate.id === (sourceId === undefined ? defaultSecretSource(sources) : sourceId),
    ) ?? null;
  const [reference, setReference] = useState("");
  const [value, setValue] = useState("");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const trimmedName = name.trim();
  const problem =
    trimmedName === "" ? null : pastedSecretNameProblem(trimmedName, props.takenNames);

  const filled = source === null ? value.trim() !== "" : reference.trim() !== "";
  const save = async (typed: string) => {
    const trimmed = typed.trim();
    if (inFlight.current || trimmedName === "" || problem !== null) return;
    const parsed = source === null ? undefined : secretRequestReference(source, reference);
    if (source === null ? trimmed === "" : reference.trim() === "") return;
    if (source !== null && parsed === undefined) {
      setError(source.invalidReferenceMessage);
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setError(null);
    // iOS offers to save a masked field that leaves the screen with text in it as a password.
    setValue("");
    const result = await storeKey({
      environmentId: props.environmentId,
      input:
        parsed === undefined
          ? // A pasted `NAME=value` line saves only the key.
            { threadId: props.threadId, value: detectPastedSecret(trimmed)?.value ?? trimmed }
          : { threadId: props.threadId, reference: parsed },
    }).finally(() => {
      inFlight.current = false;
      setSaving(false);
    });
    if (result._tag === "Success") {
      props.onAdded(pastedSecretReference(trimmedName, result.value));
      props.onClose();
      return;
    }
    setValue(typed);
    if (isAtomCommandInterrupted(result)) return;
    setError(
      parsed === undefined
        ? gt`Could not save the secret. Try again.`
        : // A provider read can fail for a reason the user can fix, like a locked vault.
          secretRequestFailureMessage(squashAtomCommandFailure(result), m),
    );
  };

  return (
    <Sheet title={gt`Add a secret`} onClose={props.onClose} dismissDisabled={saving}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="always"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          {source?.kind === "bws"
            ? bwsReferencePrivacyNote(m)
            : secretRequestPrivacyNote({ delivery: "file" }, m)}
        </Text>
        <View className="gap-1.5">
          <Text className="font-t3-medium text-sm text-foreground-muted">
            {gt({ context: "noun, the secret's value" })`Value`}
          </Text>
          {sources.length > 0 ? (
            <View className="flex-row flex-wrap gap-2">
              <Chip
                label={gt({ context: "noun, enter the secret value directly" })`Value`}
                size="small"
                selected={source === null}
                disabled={saving}
                onPress={() => {
                  setSourceId(null);
                  setReference("");
                  setError(null);
                }}
              />
              {sources.map((candidate) => (
                <Chip
                  key={candidate.id}
                  label={candidate.label}
                  size="small"
                  selected={candidate.id === source?.id}
                  disabled={saving}
                  onPress={() => {
                    setSourceId(candidate.id);
                    setReference("");
                    setError(null);
                  }}
                />
              ))}
            </View>
          ) : null}
          {source === null ? (
            <SecretTextInput
              accessibilityLabel={gt({ context: "noun, the secret's value" })`Value`}
              placeholder={gt`Paste the secret`}
              value={value}
              onChangeText={(next) => {
                setSourceId(null);
                setValue(next);
                setError(null);
                if (!nameEdited) setName(detectPastedSecret(next)?.name ?? "");
              }}
              editable={!saving}
              returnKeyType="done"
              onSubmitEditing={(typed) => void save(typed)}
            />
          ) : source.kind === "bws" ? (
            <BwsKeyPicker
              key={source.id}
              environmentId={props.environmentId}
              provider={source.id}
              reference={reference}
              suggestion={name}
              disabled={saving}
              onSelect={(next, key) => {
                setReference(next);
                setError(null);
                if (!nameEdited) setName(key);
              }}
            />
          ) : (
            <TextInput
              key={source.id}
              accessibilityLabel={gt`Reference in ${{ source: source.label }}`}
              placeholder={source.referencePlaceholder}
              value={reference}
              onChangeText={(next) => {
                setReference(next);
                setError(null);
              }}
              editable={!saving}
              autoCorrect={false}
              autoCapitalize="none"
              autoComplete="off"
              textContentType="none"
              importantForAutofill="no"
              spellCheck={false}
              returnKeyType="done"
              onSubmitEditing={() => void save(value)}
            />
          )}
        </View>
        <View className="gap-1.5">
          <Text className="font-t3-medium text-sm text-foreground-muted">
            {gt({ context: "the secret's variable name" })`Name`}
          </Text>
          <TextInput
            accessibilityLabel={gt({ context: "the secret's variable name" })`Name`}
            placeholder={EXAMPLE_KEY_NAME}
            value={name}
            onChangeText={(next) => {
              setName(next);
              setNameEdited(true);
            }}
            editable={!saving}
            autoCorrect={false}
            autoCapitalize="characters"
            autoComplete="off"
            textContentType="none"
            importantForAutofill="no"
            spellCheck={false}
            returnKeyType="done"
            onSubmitEditing={() => void save(value)}
          />
          {problem === "taken" ? (
            <Text className="font-sans text-sm text-warning-foreground">
              {gt`This message already has a key with that name.`}
            </Text>
          ) : problem === "invalid" ? (
            <Text className="font-sans text-sm text-foreground-muted">
              {gt`Use letters, digits and underscores, starting with a letter or underscore.`}
            </Text>
          ) : null}
        </View>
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
          label={gt`Add to message`}
          tone="primary"
          fullWidth
          disabled={saving || !filled || trimmedName === "" || problem !== null}
          onPress={() => void save(value)}
        />
      </ScrollView>
    </Sheet>
  );
}
