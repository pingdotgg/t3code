import type { CrystalConfig } from "@t3tools/contracts/pipelineKnowledge";
import { cjkBigrams, replaceReferenceTokens } from "@t3tools/shared/pipelineReferences";

export const DEFAULT_CONFIG: CrystalConfig = {
  passiveEnabled: true,
  semanticScanEnabled: true,
  contour: { count: 4, turns: 3, spread: 2 },
  nucleus: { count: 8, turns: 5, spread: 2 },
  dormantDays: 14,
};

function clampInt(input: unknown, min: number, max: number, fallback: number) {
  const value = typeof input === "string" || typeof input === "number" ? Number(input) : Number.NaN;
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

type Gate = CrystalConfig["contour"];

function configGate(input: unknown, defaults: Gate): Gate {
  const fields = input && typeof input === "object" ? input : {};
  return {
    count: clampInt("count" in fields ? fields.count : undefined, 2, 200, defaults.count),
    turns: clampInt("turns" in fields ? fields.turns : undefined, 2, 200, defaults.turns),
    spread: clampInt("spread" in fields ? fields.spread : undefined, 1, 50, defaults.spread),
  };
}

export function normalizeConfig(input: Record<string, unknown>): CrystalConfig {
  const contour = configGate(input.contour, DEFAULT_CONFIG.contour);
  const nucleus = configGate(input.nucleus, DEFAULT_CONFIG.nucleus);
  return {
    passiveEnabled: input.passiveEnabled !== false,
    semanticScanEnabled: input.semanticScanEnabled !== false,
    contour,
    nucleus: {
      count: Math.max(contour.count, nucleus.count),
      turns: Math.max(contour.turns, nucleus.turns),
      spread: Math.max(contour.spread, nucleus.spread),
    },
    dormantDays: clampInt(input.dormantDays, 1, 3650, DEFAULT_CONFIG.dormantDays),
  };
}

const generic = new Set([
  "这个",
  "那个",
  "这些",
  "那些",
  "东西",
  "问题",
  "事情",
  "功能",
  "需求",
  "方案",
  "项目",
  "代码",
  "文件",
  "错误",
  "用户",
  "大佬",
  "你好",
  "今天",
  "明天",
  "this",
  "that",
  "thing",
  "things",
  "issue",
  "problem",
  "feature",
  "project",
  "code",
  "file",
  "error",
  "user",
  "stuff",
  "it",
  "today",
  "please",
  "the",
]);

export function normalizeTerm(raw: string): string | null {
  const term = raw
    .trim()
    .replace(/^["'“”‘’「」『』`《〈【[(]+|["'“”‘’「」『』`》〉】\])]+$/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const size = Array.from(term).length;
  return size < 2 || size > 24 || /^\p{Number}+$/u.test(term) || generic.has(term) ? null : term;
}

export function stripSecretNotes(text: string): string {
  return text.replace(
    /\b[A-Za-z_][A-Za-z0-9_]{0,63} \((?:saved in `[^`\r\n]+`; read it inside commands and never print it|use `bws:\/\/[^`\r\n]+` with provider `[^`\r\n]+` in bws_http_request)\)\s*/g,
    "",
  );
}

export function stripToUserProse(text: string): string {
  const stripped = replaceReferenceTokens(stripSecretNotes(text), () => " ")
    .replace(
      /(?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\1[`~ \t]*(?=\n|$)|$)|$)/g,
      "\n",
    )
    .replace(/<(system-reminder|appshot|picked-element)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/(`+)[^\n]*?\1/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi, " ")
    .replace(/\[[^\]\n]+\]\([^)\n]*\)/g, " ");
  return stripped
    .split("\n")
    .filter((line) => line.length <= 1200 && !/^\s*>/.test(line) && !/^(?:\t| {4})\S/.test(line))
    .join("\n")
    .trim()
    .slice(0, 1500);
}

export function extractLocalTerms(prose: string): string[] {
  const terms = new Set<string>();
  const matches = prose.matchAll(
    /[“「『《]([^”」』》\n]{2,24})[”」』》]|"([^"\n]{2,24})"|(?<![\p{L}\p{N}])'([^'\n]{2,24})'(?![\p{L}\p{N}])|(?<![A-Za-z0-9_])([A-Z][a-zA-Z0-9_-]+(?:[ \t]+[A-Z][a-zA-Z0-9_-]+){0,2})(?![A-Za-z0-9_])|(?:称为|叫作|叫做|代号(?:是|为)?|命名为)\s*([\p{Script=Han}]{2,12})(?=[，。；、！？\s]|$)|(?<!\p{Script=Han})([\p{Script=Han}]{2,6})(?!\p{Script=Han})/gu,
  );
  for (const match of matches) {
    const term = match.slice(1).find((part) => part !== undefined);
    if (term) {
      const normalized = normalizeTerm(term);
      if (normalized) terms.add(normalized);
    }
    if (terms.size >= 16) break;
  }
  return [...terms];
}

export function matchesSeed(name: string, prose: string): boolean {
  const query = name.toLowerCase().trim();
  const body = prose.toLowerCase();
  if (body.includes(query)) return true;
  const bigrams = [...new Set(cjkBigrams(query))];
  const matches = bigrams.filter((pair) => body.includes(pair)).length;
  return matches >= 2 && matches / bigrams.length >= 0.5;
}
