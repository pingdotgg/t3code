import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

export const CODE_BLOCK_LANGUAGES = [
  { id: "", label: msg("Plain text") },
  { id: "asm", label: msg("Assembly") },
  { id: "bash", label: "Bash" },
  { id: "c", label: "C" },
  { id: "cpp", label: "C++" },
  { id: "csharp", label: "C#" },
  { id: "css", label: "CSS" },
  { id: "dart", label: "Dart" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- code language name
  { id: "diff", label: "Diff" },
  { id: "dockerfile", label: "Dockerfile" },
  { id: "elixir", label: "Elixir" },
  { id: "go", label: "Go" },
  { id: "graphql", label: "GraphQL" },
  { id: "haskell", label: "Haskell" },
  { id: "html", label: "HTML" },
  { id: "java", label: "Java" },
  { id: "javascript", label: "JavaScript" },
  { id: "json", label: "JSON" },
  { id: "jsx", label: "JSX" },
  { id: "kotlin", label: "Kotlin" },
  { id: "lua", label: "Lua" },
  { id: "markdown", label: "Markdown" },
  { id: "php", label: "PHP" },
  { id: "powershell", label: "PowerShell" },
  { id: "python", label: "Python" },
  { id: "r", label: "R" },
  { id: "ruby", label: "Ruby" },
  { id: "rust", label: "Rust" },
  { id: "scala", label: "Scala" },
  { id: "scss", label: "SCSS" },
  { id: "sql", label: "SQL" },
  { id: "svelte", label: "Svelte" },
  { id: "swift", label: "Swift" },
  { id: "systemverilog", label: "SystemVerilog" },
  { id: "toml", label: "TOML" },
  { id: "tsx", label: "TSX" },
  { id: "typescript", label: "TypeScript" },
  // oxlint-disable-next-line t3code/no-untranslated-copy -- code language name
  { id: "verilog", label: "Verilog" },
  { id: "vhdl", label: "VHDL" },
  { id: "vue", label: "Vue" },
  { id: "xml", label: "XML" },
  { id: "yaml", label: "YAML" },
  { id: "zig", label: "Zig" },
] as const;

export type CodeBlockLanguage = { readonly id: string; readonly label: string };

const LANGUAGE_ALIASES: Record<string, string> = {
  assembly: "asm",
  cc: "cpp",
  cjs: "javascript",
  cs: "csharp",
  "c#": "csharp",
  "c++": "cpp",
  cxx: "cpp",
  docker: "dockerfile",
  ex: "elixir",
  exs: "elixir",
  golang: "go",
  gql: "graphql",
  hpp: "cpp",
  hs: "haskell",
  js: "javascript",
  kt: "kotlin",
  md: "markdown",
  mjs: "javascript",
  plaintext: "",
  ps1: "powershell",
  pwsh: "powershell",
  py: "python",
  py3: "python",
  rb: "ruby",
  rs: "rust",
  s: "asm",
  sh: "bash",
  shell: "bash",
  sv: "systemverilog",
  "system-verilog": "systemverilog",
  text: "",
  ts: "typescript",
  txt: "",
  yml: "yaml",
  zsh: "bash",
};

export function languageOfInfoString(info: string): string {
  return info.trim().split(/\s+/, 1)[0] ?? "";
}

/** Plain text clears the language unless trailing metadata would be parsed as one. */
export function withInfoStringLanguage(info: string, language: string): string {
  const leading = /^\s*/.exec(info)![0];
  const rest = info.slice(leading.length + languageOfInfoString(info).length);
  if (language) return `${leading}${language}${rest}`;
  return rest.trim() ? `${leading}text${rest}` : "";
}

export function codeLanguageEntry(language: string): CodeBlockLanguage | null {
  const key = language.toLowerCase();
  const id = (Object.hasOwn(LANGUAGE_ALIASES, key) ? LANGUAGE_ALIASES[key] : undefined) ?? key;
  return CODE_BLOCK_LANGUAGES.find((entry) => entry.id === id) ?? null;
}

/** Substring matches on label or id, with the entry an alias names (`ts`, `yml`) first. */
export function filterCodeLanguages<T extends CodeBlockLanguage>(
  items: readonly T[],
  query: string,
): readonly T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  const aliasId = codeLanguageEntry(needle)?.id;
  const aliased = items.find((entry) => entry.id === aliasId);
  const matches = items.filter(
    (entry) =>
      entry !== aliased &&
      (entry.label.toLowerCase().includes(needle) || entry.id.includes(needle)),
  );
  return aliased ? [aliased, ...matches] : matches;
}

export function codeLanguageLabel(language: string, resolve: MessageResolver = mSource): string {
  const label = codeLanguageEntry(language)?.label;
  return label === undefined ? language : resolve(label);
}
