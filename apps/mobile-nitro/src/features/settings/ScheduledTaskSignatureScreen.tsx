import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_WEBHOOK_SIGNATURE,
  type ScheduleDraft,
  WEBHOOK_SIGNATURE_ENCODINGS,
} from "@t3tools/client-runtime/scheduled-task-schedule";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { msg } from "gt-i18n";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { FieldRow, SettingsPage, ToggleRow, ValueRow } from "./controls.tsx";
import {
  scheduledTaskEditorAtom,
  type ScheduledTaskEditorSession,
  updateScheduledTaskEditorDraft,
} from "./scheduledTaskDraft.ts";
import { MissingDraft } from "./ScheduledTaskPickers.tsx";

const change = (patch: Partial<Pick<ScheduleDraft, "signature" | "signatureSecret">>) =>
  updateScheduledTaskEditorDraft((draft) => ({
    ...draft,
    schedule: { ...draft.schedule, ...patch },
  }));

/** The signature check of the webhook task being edited. It changes the form's draft; the form saves. */
export function ScheduledTaskSignatureScreen() {
  const session = useAtomValue(scheduledTaskEditorAtom);
  return session === null ? <MissingDraft /> : <SignatureForm session={session} />;
}

function SignatureForm({ session }: { readonly session: ScheduledTaskEditorSession }) {
  const m = useMessages();
  const { signature, savedSignature, signatureSecret } = session.draft.schedule;
  const base = session.base.schedule.signature;
  const disabled = !useEnvironmentScope(session.environmentId, AuthOrchestrationOperateScope);
  const encodingLabel = m(msg("Encoding"));
  return (
    <SettingsPage>
      <GroupedSection
        key="switch"
        footer={m(msg("Reject requests without a valid HMAC-SHA256 signature of the body."))}
      >
        <ToggleRow
          title={m(msg("Require signature"))}
          value={signature !== null}
          disabled={disabled}
          onChange={(on) =>
            change({
              signature: on ? (savedSignature ?? DEFAULT_WEBHOOK_SIGNATURE) : null,
              signatureSecret: "",
            })
          }
        />
      </GroupedSection>
      {signature === null ? null : (
        <GroupedSection key="fields" separated>
          <FieldRow
            // Inputs are uncontrolled: one remounts when it takes a value saved elsewhere.
            key={`header:${base?.header ?? ""}`}
            label={m(msg("Header"))}
            placeholder={DEFAULT_WEBHOOK_SIGNATURE.header}
            defaultValue={signature.header}
            verbatim
            disabled={disabled}
            onChange={(header) => change({ signature: { ...signature, header } })}
          />
          <FieldRow
            key={`prefix:${base?.prefix ?? ""}`}
            label={m(msg("Prefix"))}
            placeholder={m(msg("None"))}
            defaultValue={signature.prefix}
            verbatim
            disabled={disabled}
            onChange={(prefix) => change({ signature: { ...signature, prefix } })}
          />
          <ValueRow
            key="encoding"
            label={encodingLabel}
            value={signature.encoding}
            chevron="down"
            disabled={disabled}
            menu={
              <MenuOverlay
                accessibilityTitle={encodingLabel}
                items={WEBHOOK_SIGNATURE_ENCODINGS.map((encoding) => ({
                  id: encoding,
                  title: encoding,
                  group: "encoding",
                  on: encoding === signature.encoding,
                }))}
                onSelect={(id) => {
                  const encoding = WEBHOOK_SIGNATURE_ENCODINGS.find((entry) => entry === id);
                  if (encoding) change({ signature: { ...signature, encoding } });
                }}
              />
            }
          />
          <FieldRow
            key="secret"
            label={m(msg("Secret"))}
            placeholder={m(msg("Shared secret"))}
            defaultValue={signatureSecret}
            stored={session.draft.task?.webhook?.hasSecret === true}
            secret
            disabled={disabled}
            onChange={(next) => change({ signatureSecret: next })}
          />
        </GroupedSection>
      )}
    </SettingsPage>
  );
}
