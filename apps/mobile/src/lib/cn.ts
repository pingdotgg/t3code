import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

const MAX_CACHE_ENTRIES = 2_000;
const mergeCache = new Map<string, string>();

function mergeCached(raw: string): string {
  if (raw === "") return "";
  const cached = mergeCache.get(raw);
  if (cached !== undefined) return cached;
  const merged = twMerge(raw);
  if (mergeCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = mergeCache.keys().next().value;
    if (oldest !== undefined) mergeCache.delete(oldest);
  }
  mergeCache.set(raw, merged);
  return merged;
}

export function cn(...inputs: ClassValue[]) {
  if (inputs.length === 1) {
    const first = inputs[0];
    if (typeof first === "string") return mergeCached(first);
    if (!first) return "";
  } else if (inputs.length === 2) {
    const first = inputs[0];
    const second = inputs[1];
    if ((typeof first === "string" || !first) && (typeof second === "string" || !second)) {
      const a = typeof first === "string" ? first : "";
      const b = typeof second === "string" ? second : "";
      if (a === "") return mergeCached(b);
      if (b === "") return mergeCached(a);
      return mergeCached(`${a} ${b}`);
    }
  } else if (inputs.length === 3) {
    const first = inputs[0];
    const second = inputs[1];
    const third = inputs[2];
    if (
      (typeof first === "string" || !first) &&
      (typeof second === "string" || !second) &&
      (typeof third === "string" || !third)
    ) {
      let raw = typeof first === "string" ? first : "";
      if (typeof second === "string" && second !== "") raw = raw ? `${raw} ${second}` : second;
      if (typeof third === "string" && third !== "") raw = raw ? `${raw} ${third}` : third;
      return mergeCached(raw);
    }
  }
  return mergeCached(clsx(inputs));
}
