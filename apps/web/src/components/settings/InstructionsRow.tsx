import { useGT } from "gt-react";
import { type ComponentProps, useState } from "react";

import { Textarea } from "../ui/textarea";
import { SaveMark, useSaveFeedback } from "./SaveFeedback";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useUpdateScopedSettings } from "./useScopedSettings";

type Patch = Parameters<ReturnType<typeof useUpdateScopedSettings>>[0];

/** Instructions for a model, in the person's own words. They save when the field loses focus. */
export function InstructionsRow({
  title,
  value,
  mixed,
  placeholder,
  resetLabel,
  toPatch,
  ...row
}: Omit<
  ComponentProps<typeof SettingsRow>,
  "title" | "control" | "children" | "resetAction" | "serverScoped"
> & {
  readonly title: string;
  readonly value: string;
  readonly mixed: boolean;
  /** An example of what to write. */
  readonly placeholder: string;
  readonly resetLabel: string;
  readonly toPatch: (instructions: string) => Patch;
}) {
  const gt = useGT();
  const updateSettings = useUpdateScopedSettings();
  const { status, track } = useSaveFeedback();
  const [draft, setDraft] = useState<string | null>(null);
  const save = (instructions: string) =>
    track(
      new Promise<boolean>((resolve) =>
        updateSettings(toPatch(instructions), {
          onSaved: () => {
            setDraft((current) => (current?.trim() === instructions ? null : current));
            resolve(true);
          },
          onFailed: () => resolve(false),
        }),
      ),
    );
  const commit = () => {
    if (draft === null) return;
    const instructions = draft.trim();
    if (!mixed && instructions === value) {
      setDraft(null);
      track();
    } else save(instructions);
  };
  return (
    <SettingsRow
      {...row}
      serverScoped
      mixed={mixed}
      title={
        <>
          {title}
          <SaveMark status={status} onRetry={draft === null ? undefined : commit} />
        </>
      }
      resetAction={
        mixed || value !== "" ? (
          <SettingResetButton
            ariaLabel={resetLabel}
            onClick={() => {
              setDraft(null);
              save("");
            }}
          />
        ) : null
      }
    >
      <div className="pt-3 pb-3">
        <Textarea
          aria-label={title}
          rows={3}
          value={draft ?? (mixed ? "" : value)}
          placeholder={mixed ? gt`Mixed. What you write here replaces all of them.` : placeholder}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
        />
      </div>
    </SettingsRow>
  );
}
