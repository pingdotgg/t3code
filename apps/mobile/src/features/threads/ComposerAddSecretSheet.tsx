import {
  detectPastedSecret,
  pastedSecretNameProblem,
  pastedSecretReference,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { Sheet } from "../../components/ui/Sheet";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const EXAMPLE_KEY_NAME = "API_KEY";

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
  const [value, setValue] = useState("");
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const problem = name === "" ? null : pastedSecretNameProblem(name, props.takenNames);

  const save = async (typed: string) => {
    const trimmed = typed.trim();
    if (inFlight.current || trimmed === "" || name === "" || problem !== null) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    // iOS offers to save a masked field that leaves the screen with text in it as a password.
    setValue("");
    const result = await storeKey({
      environmentId: props.environmentId,
      // A pasted `NAME=value` line saves only the key.
      input: { threadId: props.threadId, value: detectPastedSecret(trimmed)?.value ?? trimmed },
    }).finally(() => {
      inFlight.current = false;
      setSaving(false);
    });
    if (result._tag === "Success") {
      props.onAdded(pastedSecretReference(name, result.value.file));
      props.onClose();
      return;
    }
    setValue(typed);
    if (!isAtomCommandInterrupted(result)) setError(gt`Could not save the secret. Try again.`);
  };

  return (
    <Sheet title={gt`Add a secret`} onClose={props.onClose} dismissDisabled={saving}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="always"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          {secretRequestPrivacyNote({ delivery: "file" }, m)}
        </Text>
        <View className="gap-1.5">
          <Text className="font-t3-medium text-sm text-foreground-muted">
            {gt({ context: "noun, the secret's value" })`Value`}
          </Text>
          <SecretTextInput
            accessibilityLabel={gt({ context: "noun, the secret's value" })`Value`}
            placeholder={gt`Paste the secret`}
            value={value}
            onChangeText={(next) => {
              setValue(next);
              setError(null);
              if (!nameEdited) setName(detectPastedSecret(next)?.name ?? "");
            }}
            editable={!saving}
            returnKeyType="done"
            onSubmitEditing={(typed) => void save(typed)}
          />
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
          disabled={saving || value.trim() === "" || name === "" || problem !== null}
          onPress={() => void save(value)}
        />
      </ScrollView>
    </Sheet>
  );
}
