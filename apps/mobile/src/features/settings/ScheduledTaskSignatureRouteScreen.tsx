import { useAtomValue } from "@effect/atom-react";
import {
  DEFAULT_WEBHOOK_SIGNATURE,
  type ScheduleDraft,
  WEBHOOK_SIGNATURE_ENCODINGS,
} from "@t3tools/client-runtime/scheduled-task-schedule";
import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListInputRow } from "../../components/ui/ListInputRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useScheduledTaskEditor } from "./scheduled-task-editor";
import type { ScheduledTaskEditor } from "./scheduled-task-editor-state";
import { MissingTaskDraft } from "./ScheduledTaskPickerScreens";

/** The signature check of the webhook task being edited. It changes the form's draft; the form saves. */
export function ScheduledTaskSignatureRouteScreen() {
  const { editor, setEditor, saving } = useScheduledTaskEditor();
  if (!editor) return <MissingTaskDraft />;
  return (
    <SignatureForm
      editor={editor}
      saving={saving}
      onChange={(patch) =>
        setEditor((current) =>
          current
            ? {
                ...current,
                draft: { ...current.draft, schedule: { ...current.draft.schedule, ...patch } },
              }
            : current,
        )
      }
    />
  );
}

function SignatureForm(props: {
  readonly editor: ScheduledTaskEditor;
  readonly saving: boolean;
  readonly onChange: (patch: Partial<Pick<ScheduleDraft, "signature" | "signatureSecret">>) => void;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { editor, saving, onChange } = props;
  const { environmentId, draft } = editor;
  const { signature, savedSignature, signatureSecret } = draft.schedule;
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const stored =
    tasks.data?.tasks.find((task) => task.id === draft.task?.id)?.webhook?.hasSecret === true;
  const disabled = saving || !canOperate;
  return (
    <SettingsScreen title={gt`Signature`}>
      <ScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          footer={gt`Reject requests without a valid HMAC-SHA256 signature of the body.`}
        >
          <SettingsSwitchRow
            icon="lock"
            label={gt`Require signature`}
            value={signature !== null}
            disabled={disabled}
            onValueChange={(on) =>
              onChange({
                signature: on ? (savedSignature ?? DEFAULT_WEBHOOK_SIGNATURE) : null,
                signatureSecret: "",
              })
            }
          />
        </SettingsSection>
        {signature === null ? null : (
          <SettingsSection separated>
            <ListInputRow
              label={gt`Header`}
              value={signature.header}
              placeholder={DEFAULT_WEBHOOK_SIGNATURE.header}
              keyboard="verbatim"
              disabled={disabled}
              onChangeText={(header) => onChange({ signature: { ...signature, header } })}
            />
            <ListInputRow
              label={gt`Prefix`}
              value={signature.prefix}
              placeholder={gt`None`}
              keyboard="verbatim"
              disabled={disabled}
              onChangeText={(prefix) => onChange({ signature: { ...signature, prefix } })}
            />
            <SettingsSelectRow
              label={gt`Encoding`}
              value={signature.encoding}
              actions={
                disabled
                  ? []
                  : WEBHOOK_SIGNATURE_ENCODINGS.map((encoding) => ({
                      id: encoding,
                      title: encoding,
                      state: encoding === signature.encoding ? "on" : "off",
                    }))
              }
              onSelect={(id) => {
                const encoding = WEBHOOK_SIGNATURE_ENCODINGS.find((entry) => entry === id);
                if (encoding) onChange({ signature: { ...signature, encoding } });
              }}
            />
            <ListInputRow
              label={gt`Secret`}
              value={signatureSecret}
              placeholder={gt`Shared secret`}
              secret
              stored={stored}
              saving={saving}
              disabled={disabled}
              onChangeText={(next) => onChange({ signatureSecret: next })}
            />
          </SettingsSection>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
