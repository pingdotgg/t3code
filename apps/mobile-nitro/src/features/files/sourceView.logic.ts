export function advanceSourceContentsRevision(
  current: { readonly contents: string; readonly revision: number },
  contents: string,
) {
  return current.contents === contents ? current : { contents, revision: current.revision + 1 };
}
