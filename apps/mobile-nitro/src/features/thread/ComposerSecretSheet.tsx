import { RegistryContext, useAtomValue } from "@effect/atom-react";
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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { type SecureTextFieldView, T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { renderRoot, Text, TextInput, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { SecureTextField } from "../../ui/SecureTextField.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Chip } from "./AgentRequestCards.tsx";
import { BwsKeyPicker } from "./BwsKeyPicker.tsx";
import { RequestField } from "./RequestCards.tsx";

const EXAMPLE_KEY_NAME = "API_KEY";
const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};

interface SheetTarget {
  readonly session: number;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly takenNames: ReadonlyArray<string>;
  readonly onAdded: (reference: string) => void;
}

const sheetTargetAtom = Atom.make<SheetTarget | null>(null).pipe(Atom.keepAlive);
let sheet: ViewController | undefined;
let native: T3UIKit | undefined;
let sessions = 0;
const uikit = () => (native ??= new T3UIKit());

/** apps/mobile's ComposerAddSecretSheet; resolves nothing, `onAdded` gets the reference. */
export function openComposerSecretSheet(input: Omit<SheetTarget, "session">): void {
  const target = { ...input, session: ++sessions };
  appAtomRegistry.set(sheetTargetAtom, target);
  if (sheet === undefined) {
    sheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <SheetHost />
      </RegistryContext.Provider>,
      sheet,
    );
  }
  uikit().presentSheet(
    sheet,
    mNow(msg("Add a secret")),
    "",
    () => {},
    () => {
      if (appAtomRegistry.get(sheetTargetAtom)?.session === target.session) {
        appAtomRegistry.set(sheetTargetAtom, null);
      }
    },
  );
}

function SheetHost() {
  const target = useAtomValue(sheetTargetAtom);
  return target === null ? null : <SheetContent key={target.session} target={target} />;
}

function SheetContent(props: { readonly target: SheetTarget }) {
  const { target } = props;
  const theme = useTheme();
  const m = useMessages();
  // The value stays in the native field and this ref, never in rendered state.
  const value = useRef("");
  const field = useRef<SecureTextFieldView | null>(null);
  const [hasValue, setHasValue] = useState(false);
  const [name, setName] = useState("");
  const nameEdited = useRef(false);
  // Remounts the name field so a name read from the key's shape replaces its default value.
  const [nameField, setNameField] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = name === "" ? null : pastedSecretNameProblem(name, target.takenNames);
  const configAtom = serverEnvironment.configValueAtom(target.environmentId);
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
  const canUseReferences = useEnvironmentScope(target.environmentId, AuthProvidersManageScope);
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
  const filled = source === null ? hasValue : reference.trim() !== "";
  // Both fields are uncontrolled and remount on a switch, so what they held is dropped with them.
  const selectSource = (id: SecretProviderId | null) => {
    if (id === (source?.id ?? null)) return;
    setSourceId(id);
    value.current = "";
    setHasValue(false);
    setReference("");
    setError(null);
  };

  const changeValue = (text: string) => {
    setSourceId(null);
    value.current = text.trim();
    setHasValue(value.current !== "");
    setError(null);
    if (nameEdited.current) return;
    const detected = detectPastedSecret(value.current)?.name ?? "";
    if (detected !== name) {
      setName(detected);
      setNameField((revision) => revision + 1);
    }
  };
  const add = async () => {
    const typed = value.current;
    if (!filled || name === "" || problem !== null || saving) return;
    const parsed = source === null ? undefined : secretRequestReference(source, reference);
    if (source !== null && parsed === undefined) {
      setError(source.invalidReferenceMessage);
      return;
    }
    setSaving(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.storePastedSecret,
      {
        environmentId: target.environmentId,
        input:
          parsed === undefined
            ? // A pasted `NAME=value` line saves only the key.
              { threadId: target.threadId, value: detectPastedSecret(typed)?.value ?? typed }
            : { threadId: target.threadId, reference: parsed },
      },
      // Failure causes can contain the key.
      { reportFailure: false, reportDefect: false },
    );
    setSaving(false);
    if (result._tag === "Success") {
      value.current = "";
      field.current?.clear();
      // A sheet dismissed while saving leaves the draft alone.
      if (appAtomRegistry.get(sheetTargetAtom)?.session === target.session) {
        target.onAdded(pastedSecretReference(name, result.value));
        appAtomRegistry.set(sheetTargetAtom, null);
        uikit().dismissSheet();
      }
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        parsed === undefined
          ? m(msg("Could not save the secret. Try again."))
          : // A provider read can fail for a reason the user can fix, like a locked vault.
            secretRequestFailureMessage(squashAtomCommandFailure(result), m),
      );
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
      <Text fontSize={14} lineHeight={20} color={theme.muted}>
        {source?.kind === "bws"
          ? bwsReferencePrivacyNote(m)
          : secretRequestPrivacyNote({ delivery: "file" }, m)}
      </Text>
      <GroupedSection title={m(msg({ context: "noun, the secret's value" })`Value`)}>
        <View layout={{ paddingHorizontal: 12, gap: 12 }}>
          {sources.length > 0 ? (
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 12 }}>
              <Chip
                label={m(msg({ context: "noun, enter the secret value directly" })`Value`)}
                selected={source === null}
                disabled={saving}
                onPress={() => selectSource(null)}
              />
              {sources.map((candidate) => (
                <Chip
                  key={candidate.id}
                  label={candidate.label}
                  selected={candidate.id === source?.id}
                  disabled={saving}
                  onPress={() => selectSource(candidate.id)}
                />
              ))}
            </View>
          ) : null}
          {source === null ? (
            <SecureTextField
              placeholder={m(msg("Paste the secret"))}
              editable={!saving}
              onChangeText={changeValue}
              onSubmit={() => void add()}
              onMount={(view) => {
                field.current = view;
                view?.focusField();
              }}
            />
          ) : source.kind === "bws" ? (
            <BwsKeyPicker
              key={source.id}
              environmentId={target.environmentId}
              provider={source.id}
              reference={reference}
              suggestion={name}
              disabled={saving}
              onSelect={(next) => {
                setReference(next);
                setError(null);
              }}
            />
          ) : (
            <View layout={{ paddingBottom: 12 }}>
              <RequestField
                key={source.id}
                placeholder={source.referencePlaceholder}
                editable={!saving}
                onChange={(text) => {
                  setReference(text);
                  setError(null);
                }}
              />
            </View>
          )}
        </View>
      </GroupedSection>
      <GroupedSection title={m(msg({ context: "the secret's variable name" })`Name`)}>
        <View layout={{ padding: 12 }}>
          <TextInput
            key={nameField}
            defaultValue={name}
            placeholder={EXAMPLE_KEY_NAME}
            onTextChanged={(change) => {
              nameEdited.current = true;
              setName(change.text.trim());
            }}
          />
        </View>
      </GroupedSection>
      {problem !== null || error !== null ? (
        <Text fontSize={13} lineHeight={18} color={error !== null ? theme.danger : theme.muted}>
          {error ??
            (problem === "taken"
              ? m(msg("This message already has a key with that name."))
              : m(
                  msg("Use letters, digits and underscores, starting with a letter or underscore."),
                ))}
        </Text>
      ) : null}
      <Button
        label={m(msg("Add to message"))}
        tone="primary"
        fullWidth
        disabled={!filled || name === "" || problem !== null || saving}
        onPress={() => void add()}
      />
    </ScrollPage>
  );
}
