import { markdownMathRanges } from "@t2code/shared/markdownMath";
import { speakTex, type SpeakMath } from "@t2code/shared/read-aloud";
import baseRules from "speech-rule-engine/lib/mathmaps/base.json?url";
import deRules from "speech-rule-engine/lib/mathmaps/de.json?url";
import enRules from "speech-rule-engine/lib/mathmaps/en.json?url";
import esRules from "speech-rule-engine/lib/mathmaps/es.json?url";
import frRules from "speech-rule-engine/lib/mathmaps/fr.json?url";
import koRules from "speech-rule-engine/lib/mathmaps/ko.json?url";
import svRules from "speech-rule-engine/lib/mathmaps/sv.json?url";
import { getClientSettings } from "../hooks/useSettings";
import { getLocale } from "gt-react";

// Speech Rule Engine's rules for the app's languages it covers; the rest hear English. Bundled so
// the engine never fetches them from its CDN.
const RULES: Record<string, string> = {
  base: baseRules,
  de: deRules,
  en: enRules,
  es: esRules,
  fr: frRules,
  ko: koRules,
  sv: svRules,
};

let engine: Promise<typeof import("speech-rule-engine/mjs/common/system.js")> | null = null;
let engineLocale = "";
let queue: Promise<void> = Promise.resolve();

function resolveMathLocale(locale: string) {
  const language = (locale.split("-")[0] ?? "").toLowerCase();
  return language !== "base" && Object.hasOwn(RULES, language) ? language : "en";
}

function loadEngine() {
  if (!engine) {
    const current = (engine = (async () => {
      // Importing system starts rule loading immediately, so install the bundled loader first.
      const { Engine } = await import("speech-rule-engine/mjs/common/engine.js");
      Engine.getInstance().setCustomLoader(async (name: string) => {
        const load = Object.hasOwn(RULES, name) ? RULES[name] : undefined;
        if (!load) throw new Error(`No math speech rules for ${name}.`);
        return (await load()).default;
      });
      return import("speech-rule-engine/mjs/common/system.js");
    })());
    current.catch(() => {
      if (engine === current) engine = null;
    });
  }
  return engine;
}

/**
 * Words for the reply's formulas, the way screen readers say them (ClearSpeak), when replies
 * render math. Without math rendering, the reply shows TeX, so that is what is read. Replies
 * without formulas get an answer at once.
 */
export function prepareReadAloudMath(markdown: string): Promise<SpeakMath> | undefined {
  if (!getClientSettings().mathRenderingEnabled) return undefined;
  const formulas = markdownMathRanges(markdown);
  return formulas.length ? speakFormulas(formulas) : undefined;
}

function speakFormulas(
  formulas: ReadonlyArray<{ readonly tex: string; readonly display: boolean }>,
): Promise<SpeakMath> {
  const locale = resolveMathLocale(getLocale());
  const run = queue.then(async () => {
    const [sre, katex] = await Promise.all([loadEngine(), import("katex")]);
    if (engineLocale !== locale) {
      engineLocale = "";
      await sre.setupEngine({ locale, domain: "clearspeak", modality: "speech" });
      await sre.engineReady();
      engineLocale = locale;
    }
    const spoken = new Map<string, string | undefined>();
    for (const { tex, display } of formulas)
      if (!spoken.has(tex)) spoken.set(tex, speakTex(katex.default, sre.toSpeech, tex, display));
    // A formula KaTeX cannot parse is read as its source.
    return (tex: string) => spoken.get(tex);
  });
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}
