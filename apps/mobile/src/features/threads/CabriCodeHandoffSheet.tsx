import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { handoffRecipientChoices } from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  HANDOFF_NOTE_MAX_LENGTH,
  HANDOFF_TITLE_MAX_LENGTH,
} from "@t3tools/contracts/cabricodeCloud";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAtomCommand } from "../../state/use-atom-command";
import { handoffRecipientsAtom, sendHandoff } from "../cloud/cabricodeMultiplayer";

const INPUT = "min-h-12 rounded-xl bg-subtle px-4 text-base";

/** Asks a teammate, or a team, to take a look at the thread. */
export function CabriCodeHandoffSheet({ route }: StaticScreenProps<ScopedThreadRef>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, threadId } = route.params;
  const recipients = useAtomValue(handoffRecipientsAtom(environmentId));
  const reload = useAtomRefresh(handoffRecipientsAtom(environmentId));
  const send = useAtomCommand(sendHandoff, { reportFailure: false });
  const [to, setTo] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const orgId = AsyncResult.getOrElse(recipients, () => null)?.orgId;
  const { people, teams, failed, problem } = handoffRecipientChoices(recipients, m);
  const recipient = [...people, ...teams].find(({ value }) => value === to);
  usePreventRemove(busy, () => {});

  const submit = async () => {
    if (orgId === undefined || recipient === undefined || title.trim() === "") return;
    setBusy(true);
    setError(null);
    const result = await send({
      orgId,
      handoff: {
        environmentId,
        threadId,
        title: title.trim(),
        note: note.trim(),
        ...recipient.input,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      navigation.goBack();
      Dialog.alert(gt`Handed off to ${{ name: recipient.label }}`);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(sharedThreadErrorMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <FitSheet
      avoidsKeyboard
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      header={
        <SheetHeader
          title={gt`Hand off to a teammate`}
          onCancel={() => navigation.goBack()}
          confirm={{
            label: gt({ context: "verb, give a thread to a teammate" })`Hand off`,
            disabled: busy || recipient === undefined || title.trim() === "",
            onPress: () => void submit(),
          }}
        />
      }
    >
      <Text className="text-sm leading-normal text-foreground-secondary">
        <T>
          Asks someone to take a look at this thread. They see what you write here, and open the
          thread with their own access to this environment.
        </T>
      </Text>
      {error !== null ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      <AppTextInput
        className={INPUT}
        accessibilityLabel={gt({ context: "the title of a handoff" })`Title`}
        placeholder={gt`What should they look at?`}
        maxLength={HANDOFF_TITLE_MAX_LENGTH}
        editable={!busy}
        value={title}
        onChangeText={setTitle}
      />
      <AppTextInput
        multiline
        className={`${INPUT} py-3`}
        accessibilityLabel={gt`Note (optional)`}
        placeholder={gt`Note (optional)`}
        maxLength={HANDOFF_NOTE_MAX_LENGTH}
        editable={!busy}
        value={note}
        onChangeText={setNote}
      />
      {problem !== null ? (
        <Text accessibilityRole="alert" className="text-sm text-foreground-muted">
          {problem}
        </Text>
      ) : people.length + teams.length === 0 ? (
        <Text className="text-sm text-foreground-muted">
          <T>Loading…</T>
        </Text>
      ) : null}
      {failed ? <Button size="compact" label={gt`Try again`} onPress={reload} /> : null}
      {[
        { label: gt`People`, choices: people },
        { label: gt`Teams`, choices: teams },
      ].map(({ label, choices }) =>
        choices.length === 0 ? null : (
          <ListSection key={label} title={label} separated>
            {choices.map((choice) => (
              <ListChoiceRow
                key={choice.value}
                label={choice.label}
                selected={choice.value === to}
                disabled={busy}
                onPress={() => setTo(choice.value)}
              />
            ))}
          </ListSection>
        ),
      )}
    </FitSheet>
  );
}
