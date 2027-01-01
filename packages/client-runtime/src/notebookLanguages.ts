import { notebookRecord as record } from "./notebookImages.ts";

const DOTNET_LANGUAGES = new Map([
  ["csharp", "C#"],
  ["fsharp", "F#"],
  ["pwsh", "PowerShell"],
]);

/** .NET notebooks mix languages, so each code cell saves the name of the kernel that runs it. */
function dotnetCellLanguage(value: unknown): string | undefined {
  const cell = record(value);
  const { polyglot_notebook, dotnet_interactive } = record(cell.metadata);
  const saved = record(polyglot_notebook).kernelName ?? record(dotnet_interactive).language;
  if (cell.cell_type !== "code" || !saved || typeof saved !== "string") return undefined;
  // A connected database is a kernel of its own, such as "sql-sales".
  return DOTNET_LANGUAGES.get(saved) ?? saved.replace(/^(kql|sql)-.+/, "$1").slice(0, 40);
}

/** The notebook's language, and by cell index the language of each cell that saves its own. */
export function notebookLanguages(
  notebookMetadata: unknown,
  cells: readonly unknown[],
): { readonly language: string; readonly cellLanguages: readonly (string | undefined)[] } {
  const metadata = record(notebookMetadata);
  const kernelspec = record(metadata.kernelspec);
  const kernelName = typeof kernelspec.name === "string" ? kernelspec.name.toLowerCase() : "";
  const isDotnet = kernelName.startsWith(".net-");
  // A notebook moved to another kernel, such as Python, can keep stale .NET languages.
  const cellLanguages = isDotnet || !kernelName ? cells.map(dotnetCellLanguage) : [];
  const explicitLanguage = [
    // VS Code can save "polyglot-notebook" or "python" as a .NET notebook's language_info.
    isDotnet ? kernelspec.language : cellLanguages.find(Boolean),
    record(metadata.language_info).name,
    kernelspec.language,
  ].find((value): value is string => typeof value === "string" && value !== "");
  // ipykernel names its kernel "python3"; IJulia writes "julia-<spec>-<debug>-<major>.<minor>".
  const language =
    (
      explicitLanguage ??
      (kernelName === "python3" ? "python" : /^julia(?:-|$)/.test(kernelName) ? "julia" : "")
    )
      .replaceAll(/[^a-z\d+#-]/gi, "")
      .slice(0, 40) || "text";
  return { language, cellLanguages };
}
