import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  isBlankSecretDraft,
  type SecretRequestSource,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
} from "@t3tools/client-runtime/secret-request";
import { setCloudSpeechKey } from "@t3tools/client-runtime/voice-input";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import {
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechApiKey,
  type CloudSpeechProvider,
} from "@t3tools/contracts/speech";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import type { ConfirmDialogRequest } from "../../components/ui/Dialog.types";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { runSpeech } from "../voice-input/voiceDestination";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { OpenRouterSignInSection, useOpenRouterSignIn } from "./OpenRouterSignIn";

const isApiKey = Schema.is(CloudSpeechApiKey);
const TYPED = "";

/** The key an environment uses for one speech provider. */
export interface SpeechKeyTarget {
  readonly provider: CloudSpeechProvider;
  readonly environment: string;
  /** Whether the environment holds a key, which it doesn't send. */
  readonly stored: boolean;
  /** What is saved, as far as the environment tells: a secret's reference, or nothing. */
  readonly saved: SettingsSecretValue;
  readonly sources: ReadonlyArray<SecretRequestSource>;
  /** Asked before a new key is used, such as where recordings will go. */
  readonly consent: Omit<ConfirmDialogRequest, "onConfirm" | "onCancel"> | null;
}

/** What the field starts from: a reference it can show, or nothing. */
const initialDraft = ({ saved, sources }: SpeechKeyTarget): SecretSettingDraft =>
  secretSettingDraft(
    isSecretReference(saved) && sources.some(({ id }) => id === saved.provider) ? saved : "",
  );

const EMPTY_DRAFT: SecretSettingDraft = { sourceId: null, text: "" };

/**
 * The form for a speech key: its rows, and what the sheet around it shows. The text stays until the
 * environment has saved it, and is never shown again afterwards.
 */
export function useSpeechKeyForm(props: {
  readonly prepared: PreparedConnection | null;
  /** Opens the form with this at once. */
  readonly initial?: SpeechKeyTarget;
  /** Called as a key is about to change; what it returns runs once that is done. */
  readonly begin: (removing: boolean) => () => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const { prepared, begin, onDone } = props;
  const [target, setTarget] = useState<SpeechKeyTarget | null>(props.initial ?? null);
  const [draft, setDraft] = useState(() =>
    props.initial ? initialDraft(props.initial) : EMPTY_DRAFT,
  );
  const [code, setCode] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const signIn = useOpenRouterSignIn(prepared, () => {
    begin(false)();
    onDone();
  });
  const busy = saving || signIn.phase === "finishing";

  const close = () => {
    signIn.leave();
    setTarget(null);
    setDraft(EMPTY_DRAFT);
    setCode("");
    setProblem(undefined);
  };
  const open = (next: SpeechKeyTarget) => {
    setDraft(initialDraft(next));
    setTarget(next);
  };
  if (target === null) return { open, close, active: null };

  const { provider, sources, consent } = target;
  const initial = initialDraft(target);
  const changed = draft.sourceId !== initial.sourceId || draft.text !== initial.text;
  const source = sources.find(({ id }) => id === draft.sourceId);
  const agree = (action: () => void) => {
    if (consent === null) action();
    else void Dialog.confirm({ ...consent, onConfirm: action });
  };

  const write = async (value: SettingsSecretValue | null, failure: string) => {
    if (busy) return;
    if (prepared === null) return setProblem(gt`This environment is not connected.`);
    const finish = begin(value === null);
    setSaving(true);
    setProblem(undefined);
    try {
      await runSpeech(setCloudSpeechKey(prepared, provider, value));
    } catch {
      setSaving(false);
      setProblem(failure);
      return;
    }
    setSaving(false);
    // The sheet takes a moment to leave, and the key must not be on it.
    setDraft(EMPTY_DRAFT);
    finish();
    onDone();
  };
  const save = () => {
    Keyboard.dismiss();
    const value = secretSettingDraftValue(draft, sources);
    if (value === undefined || (typeof value === "string" && !isApiKey(value.trim()))) {
      setProblem(source?.invalidReferenceMessage ?? gt`Enter a valid API key.`);
      return;
    }
    agree(
      () =>
        void write(
          typeof value === "string" ? value.trim() : value,
          gt`Could not save the key. Check the connection and your permissions.`,
        ),
    );
  };
  const remove = () =>
    void Dialog.confirm({
      title: gt`Remove the ${{ provider: CLOUD_SPEECH_PROVIDER_NAMES[provider] }} key from ${{ environment: target.environment }}?`,
      message: gt`Everyone using it for dictation or read aloud will lose access.`,
      confirmText: gt`Remove key`,
      destructive: true,
      onConfirm: () =>
        void write(null, gt`Could not remove the key. Check the connection and your permissions.`),
    });

  return {
    open,
    close,
    active: {
      sheet: {
        title: CLOUD_SPEECH_LABELS[provider],
        dismissDisabled: busy,
        confirm: {
          label: gt`Save`,
          loading: saving,
          disabled: busy || !changed || isBlankSecretDraft(draft),
          onPress: save,
        },
        /** Closes the form with `leave`, after asking when something was typed. */
        onCloseRequest: (leave: () => void) => {
          if (!changed && !code.trim()) return leave();
          Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
            { text: gt`Keep editing`, style: "cancel" },
            { text: gt`Discard changes`, style: "destructive", onPress: leave },
          ]);
        },
      },
      content: (
        <>
          {provider === "openrouter" ? (
            <OpenRouterSignInSection
              signIn={signIn}
              code={code}
              disabled={saving || prepared === null}
              onChangeCode={setCode}
              onStart={() =>
                agree(() => {
                  setCode("");
                  void signIn.start();
                })
              }
            />
          ) : null}
          <ListSection
            separated
            problem={problem}
            footer={gt`Anyone with dictation access to ${{ environment: target.environment }} can bill this key.`}
          >
            {sources.length === 0 ? null : (
              <SettingsSelectRow
                key="source"
                label={gt({ context: "where a secret value comes from" })`Source`}
                value={
                  source?.label ??
                  gt({ context: "secret source: a value typed in directly" })`Value`
                }
                actions={
                  busy
                    ? []
                    : [
                        {
                          id: TYPED,
                          title: gt({
                            context: "secret source: a value typed in directly",
                          })`Value`,
                          state: draft.sourceId === null ? "on" : "off",
                        },
                        ...sources.map(({ id, label }) => ({
                          id,
                          title: label,
                          state: id === draft.sourceId ? ("on" as const) : ("off" as const),
                        })),
                      ]
                }
                onSelect={(id) => {
                  const sourceId = sources.find((candidate) => candidate.id === id)?.id ?? null;
                  if (sourceId === draft.sourceId) return;
                  setDraft({ sourceId, text: "" });
                  setProblem(undefined);
                }}
              />
            )}
            <ListInputRow
              key={draft.sourceId ?? "typed"}
              label={
                source
                  ? gt({ context: "points at a value in a secret provider" })`Reference`
                  : gt`API key`
              }
              keyboard="verbatim"
              {...(source ? {} : { secret: true })}
              stored={target.stored && !source}
              placeholder={source?.referencePlaceholder ?? ""}
              value={draft.text}
              saving={saving}
              disabled={busy}
              onChangeText={(text) => {
                setDraft({ ...draft, text });
                setProblem(undefined);
              }}
              onSubmit={() => Keyboard.dismiss()}
            />
          </ListSection>
          {target.stored ? (
            <ListSection>
              <ListActionRow
                icon="trash"
                tone="danger"
                label={gt`Remove key`}
                disabled={busy}
                onPress={remove}
              />
            </ListSection>
          ) : null}
        </>
      ),
    },
  };
}

/** The key form in a sheet of its own. */
export function SpeechKeySheet(props: {
  readonly prepared: PreparedConnection | null;
  readonly target: SpeechKeyTarget;
  /** The key was saved or removed. */
  readonly onChanged: () => void;
  readonly onClose: () => void;
}) {
  const [shown, setShown] = useState(true);
  const { active } = useSpeechKeyForm({
    prepared: props.prepared,
    initial: props.target,
    begin: () => props.onChanged,
    onDone: () => setShown(false),
  });
  return (
    <Sheet
      title={active?.sheet.title ?? CLOUD_SPEECH_LABELS[props.target.provider]}
      open={shown}
      onClose={props.onClose}
      {...(active
        ? {
            dismissDisabled: active.sheet.dismissDisabled,
            confirm: active.sheet.confirm,
            onCloseRequest: () => active.sheet.onCloseRequest(() => setShown(false)),
          }
        : {})}
    >
      <SheetFormScrollView>{active?.content}</SheetFormScrollView>
    </Sheet>
  );
}
