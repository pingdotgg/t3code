export const repository = "kodji7202-code/simplycode";
export const apiUrl = `https://api.github.com/repos/${repository}/releases/latest`;

export function releasePageUrl(release) {
  return `https://github.com/${repository}/releases/tag/${encodeURIComponent(release.tag_name)}`;
}

export function selectDownloads(release) {
  if (!release || typeof release.tag_name !== "string" || !Array.isArray(release.assets)) {
    throw new Error("Invalid GitHub release");
  }
  const asset = (pattern) =>
    release.assets.find(
      ({ name, browser_download_url: url }) =>
        typeof name === "string" &&
        pattern.test(name) &&
        typeof url === "string" &&
        url.startsWith(`https://github.com/${repository}/releases/download/`),
    )?.browser_download_url;
  return {
    windows: asset(/^SimplyCode[-.].*(?:x64|amd64)\.exe$/i),
    "mac-arm64": asset(/^SimplyCode[-.].*(?:arm64|aarch64)\.dmg$/i),
    "mac-x64": asset(/^SimplyCode[-.].*(?:x64|intel)\.dmg$/i),
  };
}

export function macCopy(downloads) {
  const available = Boolean(downloads["mac-arm64"] || downloads["mac-x64"]);
  return {
    status: available ? "PREVIEW AVAILABLE" : "NOT IN THIS RELEASE YET",
    note: available
      ? "Not notarized. First launch may require Privacy & Security → Open Anyway."
      : "No macOS installers in this release yet. Download buttons will become available when DMGs are published.",
    faq: available
      ? "Use the Apple Silicon or Intel DMG above for your Mac. If one architecture is unavailable, check the release notes for updates."
      : "The latest release does not include macOS DMGs yet. We only link to files that actually exist. Check GitHub Releases for updates; this page enables each download as soon as a matching installer is available.",
  };
}
