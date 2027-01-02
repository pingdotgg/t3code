/** Electron Builder names the non-renderer helper after the executable, even if the app was renamed. */
export function macBackendHelperPath(executable: string): string | undefined {
  const match = /^(.*\.app\/Contents)\/MacOS\/([^/]+)$/.exec(executable);
  if (!match) return undefined;
  const name = `${match[2]} Helper`;
  return `${match[1]}/Frameworks/${name}.app/Contents/MacOS/${name}`;
}
