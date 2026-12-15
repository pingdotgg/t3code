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

// Data, build and scene formats Pierre maps to no language, though Highlights lexes each.
for (const extension of ["geojson", "topojson", "webmanifest", "har"]) {
  setCustomExtension(extension, "json");
}
setCustomExtension("ndjson", "jsonl");
setCustomExtension("psql", "sql");
setCustomExtension("pgsql", "sql");
setCustomExtension("sbt", "scala");
setCustomExtension("wast", "wasm");
setCustomExtension("tscn", "gdresource");
setCustomExtension("c3", "c3");
setCustomExtension("c3i", "c3");

// Extensions are matched case-sensitively, so MAIN.PY or DATA.JSON would show as plain text.
const knownExtensions = { ...EXTENSION_TO_FILE_FORMAT, ...getCustomExtensionsMap() };
for (const [extension, language] of Object.entries(knownExtensions)) {
  const upper = extension.toUpperCase();
  if (language && !Object.hasOwn(knownExtensions, upper)) setCustomExtension(upper, language);
}
