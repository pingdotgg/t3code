import { useAtomValue } from "@effect/atom-react";
import {
  createFeedbackInbox,
  canCancelFeedback,
  feedbackFixLabel,
} from "@t3tools/client-runtime/feedback-fix";
import { managedRelaySessionAtom, type ManagedRelaySession } from "@t3tools/client-runtime/relay";
import { msg } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { TextInput, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Button } from "../../ui/Button.tsx";
import { Note } from "./controls.tsx";

export function FeedbackForm() {
  const session = useAtomValue(managedRelaySessionAtom);
  return session ? <AccountFeedback key={session.accountId} session={session} /> : null;
}
function AccountFeedback({ session }: { session: ManagedRelaySession }) {
  const m = useMessages();
  const [inbox] = useState(() => createFeedbackInbox("nitro", randomUUID, session));
  const { text, busy, error, items } = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const [epoch, setEpoch] = useState(0);
  return (
    <GroupedSection title={m(msg("Feedback"))}>
      <View layout={{ gap: 10, padding: 16 }}>
        <Note>
          {m(msg("A private sandbox prepares a fix. A maintainer reviews it before it goes live."))}
        </Note>
        <TextInput
          key={epoch}
          defaultValue=""
          multiline
          placeholder={m(msg("What should S3 Code do differently?"))}
          onTextChanged={(change) => inbox.change(change.text)}
          onBeforeTextChange={(edit) => (busy ? edit.text : edit.proposedText.slice(0, 2000))}
          layout={{ minHeight: 90 }}
        />
        <Button
          tone="primary"
          label={m(msg("Start fix"))}
          disabled={busy || !text.trim()}
          onPress={() =>
            void inbox.submit()?.then(() => {
              if (!inbox.snapshot().text) setEpoch((n) => n + 1);
            })
          }
        />
        <Button
          compact
          label={m(msg("Recent feedback"))}
          disabled={busy}
          onPress={() => void inbox.refresh()}
        />
        {error !== null ? <Note>{m(error)}</Note> : null}
        {items.map((item) => (
          <View key={item.id} layout={{ gap: 4 }}>
            <Note>{item.text}</Note>
            <Note>{feedbackFixLabel(item, m)}</Note>
            {canCancelFeedback(item) ? (
              <Button
                compact
                label={m(msg("Cancel"))}
                disabled={busy}
                onPress={() => void inbox.cancel(item.id)}
              />
            ) : null}
          </View>
        ))}
      </View>
    </GroupedSection>
  );
}
