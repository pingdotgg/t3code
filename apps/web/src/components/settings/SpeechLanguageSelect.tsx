import type { EnvironmentSpeechStatus } from "@t3tools/contracts/speech";
import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { bareSpeechLanguage, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import { useGT, useLocale } from "gt-react";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function compareLanguageLabels(left: string, right: string, locale: string): number {
  return speechLanguageLabel(left, locale).localeCompare(
    speechLanguageLabel(right, locale),
    locale,
  );
}

type ModelLanguages = Pick<
  Extract<EnvironmentSpeechStatus, { supported: true }>,
  "languages" | "supportsLanguageDetection"
>;

export function SpeechLanguageSelect({
  model,
  automaticLabel,
}: {
  readonly model: ModelLanguages | null;
  readonly automaticLabel?: string | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const preference = useClientSettings((settings) => settings.speechLanguage);
  const languages = model?.languages ?? [];
  const resolved = model
    ? effectiveSpeechLanguage(
        { languages, supportsLanguageDetection: model.supportsLanguageDetection ?? false },
        preference,
      )
    : preference;
  const effectiveLabel =
    resolved === "auto"
      ? (automaticLabel ?? gt`Auto-detect`)
      : speechLanguageLabel(resolved, locale);
  // A region saved by Apple Speech, such as pl-PL, is served by the bare language.
  const regional = bareSpeechLanguage(preference) === resolved;
  const unavailable =
    preference !== "auto" && preference !== resolved && !regional
      ? gt`${{ language: speechLanguageLabel(preference, locale) }} unavailable`
      : null;
  const label = unavailable
    ? gt`${{ language: effectiveLabel }} (${{ unavailable }})`
    : preference === "auto" && resolved !== "auto"
      ? gt`Auto (${{ language: effectiveLabel }})`
      : effectiveLabel;
  return (
    <Select
      value={regional ? resolved : preference}
      disabled={!model}
      onValueChange={(value) => {
        if (value) void updateClientSettings({ speechLanguage: value });
      }}
    >
      <SelectTrigger size="sm" aria-label={gt`Transcription language`} className="max-w-64">
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem value="auto">
          {gt({ context: "automatic language detection" })`Auto`}
        </SelectItem>
        {unavailable ? (
          <SelectItem value={preference} disabled>
            {unavailable}
          </SelectItem>
        ) : null}
        {languages
          .toSorted((left, right) => compareLanguageLabels(left, right, locale))
          .map((code) => (
            <SelectItem key={code} value={code}>
              {speechLanguageLabel(code, locale)}
            </SelectItem>
          ))}
      </SelectPopup>
    </Select>
  );
}
