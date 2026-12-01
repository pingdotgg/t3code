import { normalizeCommandPath } from "@t3tools/provider-core/server/maintenanceResolver";

export const VIBE_PYPI_PACKAGE_NAME = "mistral-vibe";

// Only uv's plain registry install is compared against the public PyPI release.
// A different requirement or persisted resolver options leave the install manual.
export function isUnconstrainedVibeUvReceipt(receipt: string): boolean {
  const sections = receipt.split(/\r?\n(?=\s*\[)/);
  const tool = sections.find((section) => /^\s*\[tool\][ \t]*\r?\n/.test(section));
  if (!tool || sections.some((section) => /^\s*\[tool\.options\]/.test(section))) {
    return false;
  }
  return (
    /^requirements[ \t]*=[ \t]*\[[ \t]*\{[ \t]*name[ \t]*=[ \t]*"mistral-vibe"[ \t]*\}[ \t]*\][ \t]*\r?$/m.test(
      tool,
    ) && !/^(?:constraints|overrides)[ \t]*=/m.test(tool)
  );
}

export function pipxOwnsCommandPath(commandPath: string, env: NodeJS.ProcessEnv): boolean {
  const normalizeDirectory = (directory: string) =>
    normalizeCommandPath(directory).replace(/\/+$/, "");
  const home = env.HOME ? normalizeDirectory(env.HOME) : undefined;
  const dataHome = env.XDG_DATA_HOME
    ? normalizeDirectory(env.XDG_DATA_HOME)
    : home === undefined
      ? undefined
      : `${home}/.local/share`;
  const venvRoots = [
    env.PIPX_HOME ? `${normalizeDirectory(env.PIPX_HOME)}/venvs/${VIBE_PYPI_PACKAGE_NAME}` : null,
    dataHome === undefined ? null : `${dataHome}/pipx/venvs/${VIBE_PYPI_PACKAGE_NAME}`,
    home === undefined ? null : `${home}/.local/pipx/venvs/${VIBE_PYPI_PACKAGE_NAME}`,
  ].filter((root): root is string => root !== null);
  const binary = normalizeCommandPath(commandPath);
  return venvRoots.some((root) => binary.startsWith(`${root}/`));
}
