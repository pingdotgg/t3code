import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  detectPastedSecret,
  pastedSecretNameProblem,
  pastedSecretReference,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import { isAtomCommandInterrupted, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T3UIKit } from "app-t3uikit";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { renderRoot, Text, TextInput, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { promptSecret } from "../../ui/uikit.ts";

const EXAMPLE_KEY_NAME = "API_KEY";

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
  // The renderer's TextInput cannot mask, so the value comes from a secure prompt and stays in a
  // ref until it is saved; the sheet shows only that one was entered.
  const value = useRef<string | null>(null);
  const [hasValue, setHasValue] = useState(false);
  const [name, setName] = useState("");
  // Remounts the name field so a name read from the key's shape replaces its default value.
  const [nameField, setNameField] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = name === "" ? null : pastedSecretNameProblem(name, target.takenNames);

  const enterValue = async () => {
    const typed = (
      await promptSecret({
        title: m(msg("Add a secret")),
        placeholder: m(msg("Paste the secret")),
        confirmText: m(msg("Done")),
      })
    )?.trim();
    if (!typed) return;
    value.current = typed;
    setHasValue(true);
    setError(null);
    const detected = detectPastedSecret(typed)?.name;
    if (name === "" && detected !== undefined) {
      setName(detected);
      setNameField((field) => field + 1);
    }
  };
  const add = async () => {
    const typed = value.current;
    if (typed === null || name === "" || problem !== null || saving) return;
    setSaving(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.storePastedSecret,
      { environmentId: target.environmentId, input: { threadId: target.threadId, value: typed } },
      // Failure causes can contain the key.
      { reportFailure: false, reportDefect: false },
    );
    setSaving(false);
    if (result._tag === "Success") {
      value.current = null;
      target.onAdded(pastedSecretReference(name, result.value.file));
      if (appAtomRegistry.get(sheetTargetAtom)?.session === target.session) {
        appAtomRegistry.set(sheetTargetAtom, null);
        uikit().dismissSheet();
      }
    } else if (!isAtomCommandInterrupted(result)) {
      setError(m(msg("Could not save the secret. Try again.")));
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
        {secretRequestPrivacyNote({ delivery: "file" }, m)}
      </Text>
      <GroupedSection>
        <GroupedRow
          icon="key"
          title={m(msg({ context: "noun, the secret's value" })`Value`)}
          detail={hasValue ? "••••••••" : m(msg("Paste the secret"))}
          chevron
          {...(saving ? { disabled: true } : { onPress: () => void enterValue() })}
        />
      </GroupedSection>
      <GroupedSection title={m(msg({ context: "the secret's variable name" })`Name`)}>
        <View layout={{ padding: 12 }}>
          <TextInput
            key={nameField}
            defaultValue={name}
            placeholder={EXAMPLE_KEY_NAME}
            onTextChanged={(change) => setName(change.text.trim())}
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
        disabled={!hasValue || name === "" || problem !== null || saving}
        onPress={() => void add()}
      />
    </ScrollPage>
  );
}
