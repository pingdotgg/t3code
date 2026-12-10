export const APP_BRAND_NAME = "RA Code";
export const CONNECT_BRAND_NAME = "RA Connect";

const BRAND_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bT3 Code\b/g, "RA Code"],
  [/\bT3 Connect\b/g, "RA Connect"],
  [/\bT3-Connect\b/g, "RA-Connect"],
  [/\bT3 Account\b/g, "RA Account"],
  [/\bT3-Account\b/g, "RA-Account"],
  [/\bT3 App\b/g, "RA App"],
  [/\bT3 Tools(?:\s+Inc\.)?\b/g, "RiparianAi"],
];

export function rebrandCustomerText(text: string): string {
  if (!text.includes("T3")) return text;
  let result = text;
  for (const [pattern, replacement] of BRAND_REPLACEMENTS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function rebrandTranslationCatalog<T>(value: T): T {
  if (typeof value === "string") {
    return rebrandCustomerText(value) as T;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const mapped = value.map((item) => {
      const next = rebrandTranslationCatalog(item);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? mapped : value) as T;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      const next = rebrandTranslationCatalog(entry);
      if (next !== entry) changed = true;
      out[key] = next;
    }
    return (changed ? out : value) as T;
  }
  return value;
}
