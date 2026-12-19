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

// Highlights has no Mojo lexer, and Mojo's syntax extends Python's.
setCustomExtension("mojo", "python");
setCustomExtension("🔥", "python");

/** The Highlights language for a code fence's language, aliasing ones it has no lexer for. */
export function highlightFenceLanguage(language: string): string {
  const name = language.toLowerCase();
  return name === "mojo" || name === "🔥" ? "python" : language;
}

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

// XML formats Pierre maps to no language, so their diffs and previews showed as plain text.
for (const extension of [
  "svg",
  "csproj",
  "fsproj",
  "vbproj",
  "props",
  "targets",
  "nuspec",
  "resx",
  "xaml",
  "plist",
  "storyboard",
  "xib",
  "xsd",
  "wsdl",
  "kml",
  "gpx",
]) {
  setCustomExtension(extension, "xml");
}

// Extensions are matched case-sensitively, so MAIN.PY or DATA.JSON would show as plain text.
const knownExtensions = { ...EXTENSION_TO_FILE_FORMAT, ...getCustomExtensionsMap() };
for (const [extension, language] of Object.entries(knownExtensions)) {
  const upper = extension.toUpperCase();
  if (language && !Object.hasOwn(knownExtensions, upper)) setCustomExtension(upper, language);
}
