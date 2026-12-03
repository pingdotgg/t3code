/**
 * rocc fork: upstream's trademark rules allow the code but not the "T3 Code" name, so the built apps
 * show "rocc". Source strings and i18n catalog keys stay as upstream wrote them (catalogs are keyed
 * by a hash of the English text), and this substitution runs where text is formatted or loaded.
 */
export const ROCC_BRAND = "rocc";

// "T3 Connect" first: it is the longer, more specific name.
// Keep in step with the pnpm patches for gt-i18n and @generaltranslation/react-core.
const REBRAND_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/T3 Connect/g, `${ROCC_BRAND} Connect`],
  [/T3 Code/g, ROCC_BRAND],
  // The data folder is ~/.rocc, and the CLI is installed as `rocc`. Hints for `t3 update`,
  // `t3 service` and `t3 up` stay: the fork refuses those commands, so `rocc update` would mislead.
  [/T3 home/g, `${ROCC_BRAND} home`],
  [/`t3(?=`| (?!(?:update|service|up)\b))/g, `\`${ROCC_BRAND}`],
  [/\bt3 (command|launcher|executable)\b/g, `${ROCC_BRAND} $1`],
];

export function rebrandText(text: string): string {
  let result = text;
  for (const [pattern, replacement] of REBRAND_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/** Applies {@link rebrandText} to every string in a loaded i18n catalog; keys are never touched. */
export function rebrandCatalog<T>(catalog: T): T {
  if (typeof catalog === "string") return rebrandText(catalog) as T;
  if (Array.isArray(catalog)) return catalog.map(rebrandCatalog) as T;
  if (catalog !== null && typeof catalog === "object") {
    return Object.fromEntries(
      Object.entries(catalog).map(([key, value]) => [key, rebrandCatalog(value)]),
    ) as T;
  }
  return catalog;
}

/**
 * Like {@link rebrandText} for command-line output: the CLI is installed as `rocc`, so its command
 * hints (`t3 serve`, `t3 pair`) say `rocc` too. Only a `t3 ` that starts a word and is followed by a
 * subcommand is rewritten, so paths (`/versions/0.1.13/t3 __service-launcher`) and package names
 * (`t3@0.1.13`) are left alone.
 */
export const rebrandCliText = (text: string): string =>
  rebrandText(text).replace(/(^|[\s`'"(])t3 (?=[a-z-])/g, "$1rocc ");
