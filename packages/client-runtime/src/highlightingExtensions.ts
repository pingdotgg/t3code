import {
  EXTENSION_TO_FILE_FORMAT,
  getCustomExtensionsMap,
  setCustomExtension,
} from "@pierre/diffs/utils/getFiletypeFromFileName";

// The default .s mapping is riscv, which the Highlights backend does not support.
for (const extension of ["asm", "ASM", "s", "S", "nasm", "NASM"]) {
  setCustomExtension(extension, "asm");
}

// Highlights has no lexer for these dialects, so they use their base language's.
setCustomExtension("luau", "lua");
setCustomExtension("xsl", "xml");
setCustomExtension("xslt", "xml");

// Pierre has no mapping for CUDA sources, but Highlights bundles a cuda lexer.
setCustomExtension("cu", "cuda");
setCustomExtension("cuh", "cuda");

// Shader sources Pierre leaves unmapped. Metal and Slang have no Highlights lexer of
// their own, so they use the closest C-family one.
const SHADER_DIALECTS: Record<string, string> = { metal: "cpp", slang: "hlsl" };
for (const [extension, language] of Object.entries(SHADER_DIALECTS)) {
  setCustomExtension(extension, language);
}
for (const extension of [
  "geom",
  "tesc",
  "tese",
  "comp",
  "rgen",
  "rint",
  "rahit",
  "rchit",
  "rmiss",
  "rcall",
  "vsh",
  "fsh",
]) {
  setCustomExtension(extension, "glsl");
}
for (const extension of ["hlsli", "fxh", "cg", "cginc", "compute", "usf", "ush"]) {
  setCustomExtension(extension, "hlsl");
}

// Extensions are matched case-sensitively, so MAIN.PY or DATA.JSON would show as plain text.
const knownExtensions = { ...EXTENSION_TO_FILE_FORMAT, ...getCustomExtensionsMap() };
for (const [extension, language] of Object.entries(knownExtensions)) {
  const upper = extension.toUpperCase();
  if (language && !Object.hasOwn(knownExtensions, upper)) setCustomExtension(upper, language);
}

/** The lexer for a code fence naming a shader dialect Highlights does not know. */
export function highlightFenceLanguage(language: string): string {
  return Object.hasOwn(SHADER_DIALECTS, language) ? SHADER_DIALECTS[language]! : language;
}
