import type { EnvironmentSpeechStatus } from "@t3tools/contracts/speech";
import {
  speechLanguageChoice,
  speechLanguageLabel,
} from "@t3tools/client-runtime/speech-model-search";
import { useGT, useLocale, useMessages } from "gt-react";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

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
  const m = useMessages();
  const locale = useLocale();
  const preference = useClientSettings((settings) => settings.speechLanguage);
  const { label, unavailable, languages } = speechLanguageChoice(
    { model, preference, locale, automaticLabel },
    m,
  );
  return (
    <Select
      value={preference}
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
        {languages.map((code) => (
          <SelectItem key={code} value={code}>
            {speechLanguageLabel(code, locale)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
