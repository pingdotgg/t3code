export interface SourceContentsRevision {
  readonly contents: string;
  readonly revision: number;
}

export function advanceSourceContentsRevision(
  current: SourceContentsRevision,
  contents: string,
): SourceContentsRevision {
  return current.contents === contents ? current : { contents, revision: current.revision + 1 };
}

export function sourceContentResetKey(path: string, contents: string): string {
  return `source:${path}:${contents.length}`;
}
