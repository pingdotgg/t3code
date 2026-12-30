import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { handoffRecipientChoices } from "@t3tools/client-runtime/state/cabricodeMultiplayer";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  HANDOFF_NOTE_MAX_LENGTH,
  HANDOFF_TITLE_MAX_LENGTH,
} from "@t3tools/contracts/cabricodeCloud";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";
import { useState } from "react";

import { handoffRecipientsAtom, sendHandoff } from "../../cloud/cabricodeMultiplayer.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useBottomInset } from "../../ui/bottomInsets.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { ChoiceRow } from "../settings/controls.tsx";

/** apps/mobile's CabriCodeHandoffSheet: asks a teammate, or a team, to look at the thread. */
export function CabriCodeHandoffScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const bottomInset = useBottomInset();
  const { environmentId, threadId } = useRoute().params as DetailRoutes["ThreadTeammateHandoff"];
  const recipients = useAtomValue(handoffRecipientsAtom(environmentId));
  const reload = useAtomRefresh(handoffRecipientsAtom(environmentId));
  const [to, setTo] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const orgId = AsyncResult.getOrElse(recipients, () => null)?.orgId;
  const { people, teams, failed, problem } = handoffRecipientChoices(recipients, m);
  const recipient = [...people, ...teams].find(({ value }) => value === to);
  const tooLong =
    title.trim().length > HANDOFF_TITLE_MAX_LENGTH || note.trim().length > HANDOFF_NOTE_MAX_LENGTH;

  const submit = async () => {
    if (orgId === undefined || recipient === undefined || title.trim() === "") return;
    dismissKeyboard();
    setBusy(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      sendHandoff,
      {
        orgId,
        handoff: {
          environmentId,
          threadId,
          title: title.trim(),
          note: note.trim(),
          ...recipient.input,
        },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Success") {
      navigation.goBack();
      void showAlert(mNow(msg`Handed off to ${{ name: recipient.label }}`), "");
    } else if (!isAtomCommandInterrupted(result)) {
      setError(sharedThreadErrorMessage(squashAtomCommandFailure(result), mNow));
    }
  };

  const inputStyle = { background: theme.inputBackground, cornerRadius: 12 };
  const shownError =
    error ?? (tooLong ? m(msg("The title or the note is too long. Shorten it.")) : null);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <View layout={{ flex: 1 }}>
        <ScrollPage lazy gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={20}>
          <Text key="about" fontSize={14} color={theme.secondary} numberOfLines={0}>
            {m(
              msg(
                "Asks someone to take a look at this thread. They see what you write here, and open the thread with their own access to this environment.",
              ),
            )}
          </Text>
          <View key="title" layout={{ paddingHorizontal: 12 }} style={inputStyle}>
            <TextInput
              layout={{ height: 48 }}
              placeholder={m(msg("What should they look at?"))}
              defaultValue=""
              onTextChanged={({ text }) => setTitle(text)}
            />
          </View>
          <View
            key="note"
            layout={{ paddingHorizontal: 12, paddingTop: 8, paddingBottom: 8 }}
            style={inputStyle}
          >
            <TextInput
              multiline
              layout={{ height: undefined, minHeight: 72, maxHeight: 200 }}
              placeholder={m(msg("Note (optional)"))}
              defaultValue=""
              onTextChanged={({ text }) => setNote(text)}
            />
          </View>
          {problem !== null || people.length + teams.length === 0 ? (
            <Text key="problem" fontSize={14} color={theme.muted} numberOfLines={0}>
              {problem ?? m(msg("Loading…"))}
            </Text>
          ) : null}
          {failed ? (
            <Button key="retry" compact label={m(msg("Try again"))} onPress={reload} />
          ) : null}
          {[
            { label: m(msg("People")), choices: people },
            { label: m(msg("Teams")), choices: teams },
          ].map(({ label, choices }) =>
            choices.length === 0 ? null : (
              <GroupedSection key={label} separated title={label}>
                {choices.map((choice) => (
                  <ChoiceRow
                    key={choice.value}
                    title={choice.label}
                    selected={choice.value === to}
                    disabled={busy}
                    onPress={() => setTo(choice.value)}
                  />
                ))}
              </GroupedSection>
            ),
          )}
        </ScrollPage>
      </View>
      <View
        layout={{
          gap: 8,
          paddingTop: 12,
          paddingBottom: bottomInset + 16,
          paddingLeft: 20,
          paddingRight: 20,
        }}
      >
        {shownError === null ? null : (
          <Text fontSize={14} color={theme.danger} numberOfLines={0}>
            {shownError}
          </Text>
        )}
        <Button
          label={
            busy
              ? m(msg("Sending…"))
              : m(msg({ context: "verb, give a thread to a teammate" })`Hand off`)
          }
          tone="primary"
          fullWidth
          disabled={busy || tooLong || recipient === undefined || title.trim() === ""}
          onPress={() => void submit()}
        />
      </View>
    </View>
  );
}
