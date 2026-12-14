import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type MoorageArtifact } from "@t3tools/contracts";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { artifactsEnvironment } from "../data";
import { readFile, readNotePicture } from "../files";
import { noteMarkdown } from "../noteMarkdown";

/** Names an artifact of any server. */
export interface ArtifactAddress {
  readonly environmentId: EnvironmentId;
  readonly number: number;
}

const DRAG = /^moorage-artifact:(.+):(\d+)$/;

/** How an artifact is written down while it is dragged. */
export const dragText = ({ environmentId, number }: ArtifactAddress) =>
  `moorage-artifact:${environmentId}:${number}`;

export function draggedArtifact(text: string): ArtifactAddress | null {
  const [, environmentId, number] = DRAG.exec(text.trim()) ?? [];
  return environmentId === undefined
    ? null
    : { environmentId: EnvironmentId.make(environmentId), number: Number(number) };
}

/** A note as a file anybody can read, with its pictures beside it. */
async function noteFiles(environmentId: EnvironmentId, artifact: MoorageArtifact) {
  const { markdown, pictures } = noteMarkdown(artifact.note ?? {});
  const name = artifact.title.replace(/[\\/:*?"<>|]+/g, " ").trim() || "Note";
  const shown = await Promise.all(
    pictures.map((picture) =>
      readNotePicture({ environmentId, artifact }, picture.key, picture.name),
    ),
  );
  if (shown.includes(null)) return null;
  return [
    new File([`# ${artifact.title}\n\n${markdown}\n`], `${name}.md`, { type: "text/markdown" }),
    ...shown.filter((file) => file !== null),
  ];
}

/** A Snap's words and facts, on lines of their own below what the message already says. */
function snapText({ title, words, facts, file }: MoorageArtifact) {
  const named = title !== file?.name && !words.startsWith(title);
  const lines = [
    ...(named ? [title] : []),
    ...(words ? [words] : []),
    ...facts.map(([label, value]) => `${label}: ${value}`),
  ];
  return lines.length === 0 ? "" : `\n${lines.join("\n")}\n`;
}

/** What a message takes along for an artifact, read now; null when it can't be read. */
export async function readForMessage({ environmentId, number }: ArtifactAddress): Promise<{
  readonly files: ReadonlyArray<File>;
  /** What the person can read and change in the message box. */
  readonly text: string;
} | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    artifactsEnvironment.artifact({ environmentId, input: { number } }),
    { reportFailure: false, reportDefect: false, refresh: true },
  );
  if (result._tag === "Failure") return null;
  const artifact = result.value;
  if (artifact.kind === "note") {
    const files = await noteFiles(environmentId, artifact);
    return files && { files, text: "" };
  }
  const file = await readFile({ environmentId, artifact });
  return file && { files: [file], text: artifact.kind === "snap" ? snapText(artifact) : "" };
}
