// Build-time rebrand of upstream "T3 Code" display copy to "T4" without touching
// hundreds of shared source files or translation catalogs.
const T3_CODE_DISPLAY_PATTERN = /\bT3 Code(?=s\b|\b)/g;

export function rewriteT4BrandCopy(text: string): string {
  return text.replace(T3_CODE_DISPLAY_PATTERN, "T4");
}

export function t4BrandPlugin() {
  return {
    name: "t4:brand-copy",
    generateBundle(
      _options: unknown,
      bundle: Record<string, { type: string; code?: string; source?: string | Uint8Array }>,
    ) {
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk" && typeof output.code === "string") {
          output.code = rewriteT4BrandCopy(output.code);
        } else if (output.type === "asset" && typeof output.source === "string") {
          output.source = rewriteT4BrandCopy(output.source);
        }
      }
    },
  };
}
