import { speechLanguageLabel } from "@t3tools/client-runtime/speech-model-search";
import type { EnvironmentSpeechModel, SpeechBenchmarkTier } from "@t3tools/contracts/speech";
import { T, useLocale, Var } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";

export function useSpeechModelSizeFormatter() {
  const locale = useFormattingLocale();
  return (bytes: number) =>
    `${Math.round(bytes / 1024 / 1024).toLocaleString(locale, { useGrouping: false })} MB`;
}

export function ModelBenchmarks({
  model,
  languages,
  tier,
  facts,
}: {
  model: EnvironmentSpeechModel;
  languages: readonly string[];
  tier: SpeechBenchmarkTier | undefined;
  /** Plain facts, such as language count and size, shown after the scores. */
  facts: readonly string[];
}) {
  const locale = useLocale();
  const decimal = new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: 2 });
  const data = model.benchmark;
  const seconds = tier === undefined ? undefined : data?.secondsPer30s[tier];
  const visible = !data
    ? []
    : languages.length
      ? languages
      : [model.languages.find((code) => data.accuracy[code]) ?? model.languages[0]].filter(
          (code): code is string => code !== undefined,
        );
  return (
    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
      {visible.map((code) => {
        const score = data?.accuracy[code];
        return (
          <span key={code}>
            {score ? (
              <T>
                <Var>{speechLanguageLabel(code, locale)}</Var>:{" "}
                <strong className="font-medium text-foreground">
                  <Var>{score.grade}</Var>
                </strong>{" "}
                (<Var>{decimal.format(score.errorPercent)}</Var>% error)
              </T>
            ) : (
              <T>
                <Var>{speechLanguageLabel(code, locale)}</Var>: not benchmarked
              </T>
            )}
          </span>
        );
      })}
      {data ? (
        <span>
          {seconds === undefined ? (
            <T>Speed: update server for this benchmark</T>
          ) : seconds === null ? (
            <T>Speed: not benchmarked</T>
          ) : (
            <T>
              Speed:{" "}
              <strong className="font-medium text-foreground">
                <Var>{decimal.format(seconds)}</Var> s
              </strong>{" "}
              / 30 s
            </T>
          )}
        </span>
      ) : null}
      {facts.map((fact) => (
        <span key={fact}>{fact}</span>
      ))}
    </div>
  );
}
