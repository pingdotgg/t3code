import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { Draft } from "./manuscriptWorkflow";
import { isDraft, versionsFile, wordCount, type Version } from "./studyData";
import { readStudyFile, studyFile, studyFolderName, writeStudyFile } from "./studyFiles";
import { markdownFromWord, wordFromMarkdown } from "./wordFile";

export const mainPath = studyFolderName + "/Main.docx";
const versionData = (number: number) => `${studyFolderName}/data/versions/${number}.json`;
const fileName = (name: string) =>
  name
    // Windows refuses control characters in file names.
    .replaceAll(/[<>:"/\\|?*\u0000-\u001f]/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim()
    .slice(0, 60)
    .replace(/[. ]+$/u, "");

export type MainState = "none" | "current" | "edited" | "large" | "unreadable";

export async function readVersion(study: EnvironmentProject, number: number) {
  const file = await readStudyFile(study, versionData(number));
  if (!file || file.revision === null || file.truncated) return null;
  try {
    const data: unknown = JSON.parse(file.contents);
    return isDraft(data) ? data : null;
  } catch {
    return null;
  }
}

/** Adds a numbered Word copy. Existing files are never written over. Null when it did not save. */
export async function saveVersion(
  study: EnvironmentProject,
  draft: Draft,
  name: string,
  word?: string,
): Promise<Version | null> {
  const index = studyFile(study, versionsFile);
  await index.load();
  const { value, status } = index.getSnapshot();
  if (status !== "ready") return null;
  let number = Math.max(0, ...value.items.map((item) => item.number)) + 1;
  const path = () =>
    `${studyFolderName}/Versions/${["v" + String(number).padStart(3, "0"), fileName(name)].filter(Boolean).join(" ")}.docx`;
  // The list can be missing versions whose files are still in the folder.
  for (let tries = 0; tries < 50; tries++) {
    const [copy, data] = await Promise.all([
      readStudyFile(study, path(), "base64"),
      readStudyFile(study, versionData(number)),
    ]);
    if (!copy || !data) return null;
    if (copy.revision === null && data.revision === null) break;
    number++;
    if (tries === 49) return null;
  }
  const version: Version = {
    number,
    name: name.trim(),
    at: new Date().toISOString(),
    words: wordCount(draft.body),
    file: path(),
  };
  const contents = word ?? (await wordFromMarkdown(draft.body));
  if ((await writeStudyFile(study, version.file, contents, null, "base64")) !== "saved")
    return null;
  const data = JSON.stringify(draft, null, 2) + "\n";
  if ((await writeStudyFile(study, versionData(number), data, null)) !== "saved") return null;
  const latest = index.getSnapshot().value;
  return (await index.save({ ...latest, items: [version, ...latest.items] }, true))
    ? version
    : null;
}

/** The newest version when it already holds this draft, otherwise a new one. */
export async function keepDraft(study: EnvironmentProject, draft: Draft, name: string) {
  const index = studyFile(study, versionsFile);
  await index.load();
  const latest = index.getSnapshot().value.items[0];
  const saved = latest && (await readVersion(study, latest.number));
  if (latest && saved && JSON.stringify(saved) === JSON.stringify(draft)) return latest;
  return saveVersion(study, draft, name);
}

export async function mainState(study: EnvironmentProject): Promise<MainState> {
  const index = studyFile(study, versionsFile);
  const file = await readStudyFile(study, mainPath, "base64");
  if (!file) return "unreadable";
  if (file.revision === null) return "none";
  if (file.revision === index.getSnapshot().value.main?.revision) return "current";
  return file.truncated ? "large" : "edited";
}

/** Writes Main.docx, unless Word or anyone else changed it since Kepler last wrote or read it. */
export async function updateMain(
  study: EnvironmentProject,
  draft: Draft,
  name: string,
): Promise<"saved" | "edited" | "failed"> {
  const version = await keepDraft(study, draft, name);
  const index = studyFile(study, versionsFile);
  const existing = await readStudyFile(study, mainPath, "base64");
  if (!version || !existing) return "failed";
  const { main } = index.getSnapshot().value;
  if (existing.revision !== null && !main) return "edited";
  const contents = await wordFromMarkdown(draft.body);
  const outcome = await writeStudyFile(
    study,
    mainPath,
    contents,
    existing.revision === null ? null : [main!.revision],
    "base64",
  );
  if (outcome === "changed") return "edited";
  if (outcome !== "saved") return "failed";
  const written = await readStudyFile(study, mainPath, "base64");
  if (!written?.revision) return "failed";
  const latest = index.getSnapshot().value;
  const saved = await index.save(
    { ...latest, main: { number: version.number, revision: written.revision } },
    true,
  );
  return saved ? "saved" : "failed";
}

/**
 * Takes the text of a Main.docx that was edited in Word. The draft it replaces and the Word file
 * itself, with its pictures, comments and layout, are both kept as versions first.
 */
export async function takeWordEdits(
  study: EnvironmentProject,
  draft: Draft,
  names: { before: string; edits: string },
): Promise<Draft | null> {
  const file = await readStudyFile(study, mainPath, "base64");
  if (!file?.revision || file.truncated) return null;
  const next = { ...draft, body: await markdownFromWord(file.contents) };
  if (draft.body.trim() && !(await keepDraft(study, draft, names.before))) return null;
  const version = await saveVersion(study, next, names.edits, file.contents);
  if (!version) return null;
  const index = studyFile(study, versionsFile);
  const latest = index.getSnapshot().value;
  const main = { number: version.number, revision: file.revision };
  return (await index.save({ ...latest, main }, true)) ? next : null;
}
