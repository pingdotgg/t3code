/** A path activated in terminal output as the file panel opens it: workspace-relative inside `cwd`. */
export function workspacePathFor(path: string, cwd: string): string {
  const root = cwd.replace(/\/+$/u, "");
  if (root.length > 0 && path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  return path.replace(/^\.\//u, "");
}
