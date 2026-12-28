import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import { part, plural, T, useGT, useLocale, Var } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { compareLanguageLabels } from "./SpeechLanguageSelect";

export function useSpeechModelSizeFormatter() {
  const locale = useFormattingLocale();
  return (bytes: number) => {
    const megabytes = bytes / 1024 / 1024;
    return megabytes >= 1024
      ? `${(megabytes / 1024).toLocaleString(locale, { maximumFractionDigits: 1 })} GB`
      : `${Math.round(megabytes).toLocaleString(locale)} MB`;
  };
}

const commonLanguages = [
  "en",
  "zh",
  "hi",
  "es",
  "fr",
  "bn",
  "pt",
  "id",
  "ur",
  "ru",
  "de",
  "ja",
  "mr",
  "vi",
  "te",
  "sw",
  "ha",
  "tr",
  "tl",
  "ta",
  "jw",
  "ko",
  "am",
  "th",
  "it",
  "gu",
  "kn",
  "yo",
];

export function orderSpeechLanguages(
  languages: readonly string[],
  preferred: readonly string[],
  locale = "en",
) {
  const order = [...new Set([...preferred, ...commonLanguages])];
  const rank = new Map(order.map((code, index) => [code, index]));
  return languages.toSorted(
    (left, right) =>
      (rank.get(left) ?? order.length) - (rank.get(right) ?? order.length) ||
      compareLanguageLabels(left, right, locale),
  );
}

/** What a model's own line leaves out. */
export function ModelDetails(props: {
  /** Given where the name itself may be cut off. */
  name?: string;
  languages: readonly string[];
  linkedFrom?: string | undefined;
  streaming?: boolean;
  translation?: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { languages } = props;
  return (
    <div className="flex max-w-64 flex-col gap-1 text-pretty">
      {props.name ? <p className="font-medium">{props.name}</p> : null}
      {languages.length > 5 ? (
        <p>
          {gt`${plural(
            { count: languages.length },
            {
              one: part`${{ count: languages.length }} language`,
              other: part`${{ count: languages.length }} languages`,
            },
          )}`}
        </p>
      ) : languages.length > 0 ? (
        <p>
          {new Intl.ListFormat(locale).format(
            languages.map((code) => speechLanguageLabel(code, locale)),
          )}
        </p>
      ) : null}
      {props.streaming ? <p>{gt`This model can transcribe speech while you record.`}</p> : null}
      {props.translation ? (
        <p>{gt`Can write English text from speech in another language. Turn on Translate to English to use it.`}</p>
      ) : null}
      {props.linkedFrom ? (
        <p className="break-all">
          <T>
            Using your file at <Var>{props.linkedFrom}</Var>
          </T>
        </p>
      ) : null}
    </div>
  );
}
