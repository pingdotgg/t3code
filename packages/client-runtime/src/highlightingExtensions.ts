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

// Pierre maps these to no language, though Highlights bundles a lexer for each.
for (const extension of ["hxx", "ipp", "tpp", "inl"]) {
  setCustomExtension(extension, "cpp");
}
setCustomExtension("gradle", "groovy");
setCustomExtension("edn", "clojure");
setCustomExtension("mustache", "handlebars");
setCustomExtension("csx", "csharp");

// Extensions are matched case-sensitively, so MAIN.PY or DATA.JSON would show as plain text.
const knownExtensions = { ...EXTENSION_TO_FILE_FORMAT, ...getCustomExtensionsMap() };
for (const [extension, language] of Object.entries(knownExtensions)) {
  const upper = extension.toUpperCase();
  if (language && !Object.hasOwn(knownExtensions, upper)) setCustomExtension(upper, language);
}

// Fence ids Highlights has no lexer for, each mapped to a close one it has.
const FENCE_LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  console: "shellsession",
  gitignore: "ini",
  ipython: "python",
  py3: "python",
  python3: "python",
  terminal: "shellsession",
};

/** The Highlights language for a code fence's id; the block's label keeps the id as written. */
export function highlighterLanguageOf(language: string): string {
  return Object.hasOwn(FENCE_LANGUAGE_ALIASES, language)
    ? FENCE_LANGUAGE_ALIASES[language]!
    : language;
}
