/** Compare the spellings the server and the tree produce for the same folder. */
function normalizeTerminalCwd(value: string, platform: string): string {
  const trimmed = value.length > 1 ? value.replace(/[\\/]+$/, "") : value;
  return platform === "win32" ? trimmed.replaceAll("\\", "/").toLowerCase() : trimmed;
}

export function sameTerminalCwd(left: string, right: string, platform: string): boolean {
  return normalizeTerminalCwd(left, platform) === normalizeTerminalCwd(right, platform);
}
