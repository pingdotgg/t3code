import { TRADITIONAL_CHINESE } from "@t3tools/shared/speech";
import type { SpeechModel } from "./model.ts";

let converter: Promise<(text: string) => string> | undefined;

/**
 * Local models only take "zh" and mostly write Simplified characters. The dictionary loads on
 * first use. "tw" converts characters only; "twp" would also swap spoken words (文件 -> 檔案).
 */
export async function loadScriptConverter(
  model: SpeechModel,
  requestedLanguage: string,
): Promise<(text: string) => string> {
  if (
    requestedLanguage !== TRADITIONAL_CHINESE ||
    !model.languages.includes("zh") ||
    model.writesTraditionalChinese
  )
    return (text) => text;
  converter ??= import("opencc-js/cn2t").then(({ Converter }) => {
    const convert = Converter({ from: "cn", to: "tw" });
    // OpenCC writes the formal 臺; everyday Taiwanese writing uses 台.
    return (text) => convert(text).replaceAll("臺", "台");
  });
  return converter;
}
