import { expect, it } from "vite-plus/test";

import {
  CODE_BLOCK_LANGUAGES,
  codeLanguageEntry,
  filterCodeLanguages,
  languageOfInfoString,
} from "./composer-code-languages";

it("recognizes plain-text fence info strings without treating metadata as the language", () => {
  const entries = ["Text", "TEXT", "plaintext", "txt"].map((language) =>
    codeLanguageEntry(languageOfInfoString(` ${language} title=notes.txt`)),
  );

  expect(entries).toEqual(Array.from({ length: 4 }, () => ({ id: "", label: "Plain text" })));
});

it("resolves hardware description language fences to their picker entries", () => {
  expect(
    ["verilog", "sv", "System-Verilog", "vhdl"].map((language) => codeLanguageEntry(language)?.id),
  ).toEqual(["verilog", "systemverilog", "systemverilog", "vhdl"]);
});

it("ranks the language an alias names first when filtering the picker", () => {
  const firstIds = ["ts", "yml", "TXT"].map(
    (query) => filterCodeLanguages(CODE_BLOCK_LANGUAGES, query)[0]?.id,
  );

  expect(firstIds).toEqual(["typescript", "yaml", ""]);
});

it("does not treat Object.prototype keys as language aliases", () => {
  expect(codeLanguageEntry("constructor")).toBeNull();
  expect(filterCodeLanguages(CODE_BLOCK_LANGUAGES, "__proto__")).toEqual([]);
});

it("resolves a C# info string to the built-in C# entry", () => {
  expect(codeLanguageEntry("C#")?.id).toBe("csharp");
});
