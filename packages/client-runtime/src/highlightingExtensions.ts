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

// Extensions are matched case-sensitively, so MAIN.PY or DATA.JSON would show as plain text.
const knownExtensions = { ...EXTENSION_TO_FILE_FORMAT, ...getCustomExtensionsMap() };
for (const [extension, language] of Object.entries(knownExtensions)) {
  const upper = extension.toUpperCase();
  if (language && !Object.hasOwn(knownExtensions, upper)) setCustomExtension(upper, language);
}
