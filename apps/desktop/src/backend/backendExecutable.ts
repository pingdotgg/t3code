/**
 * Runs the backend and its recovery worker, which only tracks a backend on its own executable.
 * macOS can give a Node process on the main app's binary its own Dock icon; the bundled Helper is
 * an LSUIElement app. Electron's own `fork` reads this untyped property on macOS too.
 */
export const backendExecutable = (platform: NodeJS.Platform): string =>
  (platform === "darwin"
    ? (process as { readonly helperExecPath?: string }).helperExecPath
    : undefined) ?? process.execPath;
