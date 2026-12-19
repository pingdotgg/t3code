import { markdownMathRanges } from "@t3tools/shared/markdownMath";
import { speakTex, type SpeakMath } from "@t3tools/shared/read-aloud";

// apps/web's speech/readAloudMath. Speech Rule Engine's rules for the app's languages it covers;
// the rest hear English. Bundled as lazy chunks so the engine never fetches them from its CDN.
const RULES: Record<string, () => Promise<{ default: string }>> = {
  base: () => import("speech-rule-engine/lib/mathmaps/base.json?raw"),
  de: () => import("speech-rule-engine/lib/mathmaps/de.json?raw"),
  en: () => import("speech-rule-engine/lib/mathmaps/en.json?raw"),
  es: () => import("speech-rule-engine/lib/mathmaps/es.json?raw"),
  fr: () => import("speech-rule-engine/lib/mathmaps/fr.json?raw"),
  ko: () => import("speech-rule-engine/lib/mathmaps/ko.json?raw"),
  sv: () => import("speech-rule-engine/lib/mathmaps/sv.json?raw"),
};

let engine: Promise<typeof import("speech-rule-engine/mjs/common/system.js")> | null = null;
let engineLocale = "";

async function loadEngine(locale: string) {
  if (!engine || engineLocale !== locale) {
    engineLocale = locale;
    engine = (async () => {
      // Importing system starts rule loading immediately, so install the bundled loader first.
      const { Engine } = await import("speech-rule-engine/mjs/common/engine.js");
      Engine.getInstance().setCustomLoader(async (name: string) => {
        const load = RULES[name];
        if (!load) throw new Error(`No math speech rules for ${name}.`);
        return (await load()).default;
      });
      // The system module, not the package index, which loads the command line and its Node probes.
      const sre = await import("speech-rule-engine/mjs/common/system.js");
      await sre.setupEngine({ locale, domain: "clearspeak", modality: "speech" });
      await sre.engineReady();
      return sre;
    })();
    engine.catch(() => {
      engine = null;
    });
  }
  return engine;
}

/**
 * Words for the reply's formulas, the way screen readers say them (ClearSpeak), when replies
 * render math. Without math rendering, the reply shows TeX, so that is what is read. Replies
 * without formulas get an answer at once.
 */
export function prepareReadAloudMath(
  markdown: string,
  options: { readonly mathRenderingEnabled: boolean; readonly locale: string },
): Promise<SpeakMath> | undefined {
  if (!options.mathRenderingEnabled) return undefined;
  const formulas = markdownMathRanges(markdown);
  return formulas.length ? speakFormulas(formulas, options.locale) : undefined;
}

async function speakFormulas(
  formulas: ReadonlyArray<{ readonly tex: string; readonly display: boolean }>,
  locale: string,
): Promise<SpeakMath> {
  const language = locale.split("-")[0] ?? "en";
  const [sre, katex] = await Promise.all([
    loadEngine(language in RULES ? language : "en"),
    import("katex"),
  ]);
  const spoken = new Map<string, string | undefined>();
  for (const { tex, display } of formulas)
    if (!spoken.has(tex)) spoken.set(tex, speakTex(katex.default, sre.toSpeech, tex, display));
  // A formula KaTeX cannot parse is read as its source.
  return (tex) => spoken.get(tex);
}
