export type MarkdownImageLoad =
  | { readonly kind: "immediate" }
  | { readonly kind: "tap"; readonly hostname: string }
  | { readonly kind: "unavailable" };

export function markdownImageLoad(uri: string): MarkdownImageLoad {
  const source = uri.trim();
  if (source.length === 0) return { kind: "unavailable" };
  if (!/^(?:https?:|\/\/)/i.test(source)) return { kind: "immediate" };
  try {
    const { hostname } = new URL(source.startsWith("//") ? `https:${source}` : source);
    return hostname ? { kind: "tap", hostname } : { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}
