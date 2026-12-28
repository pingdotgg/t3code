import { TRADITIONAL_CHINESE } from "@t3tools/shared/speech";

let converter: Promise<(text: string) => string> | undefined;

/**
 * Local models only take "zh" and mostly write Simplified characters. The dictionary loads on
 * first use. "tw" converts characters only; "twp" would also swap spoken words (文件 -> 檔案).
 */
export async function loadScriptConverter(language: string): Promise<(text: string) => string> {
  if (language !== TRADITIONAL_CHINESE) return (text) => text;
  converter ??= import("opencc-js/cn2t").then(({ Converter }) =>
    Converter({ from: "cn", to: "tw" }),
  );
  return converter;
}
