// Runs before any dependency is installed: every release job waits for it.
const PRERELEASE_LABELS = {
  nightly: "Nightly",
  preview: "Preview (maintainer test build, do not install)",
};

// The version previews the next patch after the one in apps/desktop/package.json.
function prereleaseVersion({ channel, desktopVersion, date, runNumber, sha }) {
  const core = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(desktopVersion);
  if (!core) throw new Error(`Invalid desktop package version '${desktopVersion}'.`);
  const day = new Date(date).toISOString().slice(0, 10).replaceAll("-", "");
  const version = `${core[1]}.${core[2]}.${Number(core[3]) + 1}-${channel}.${day}.${runNumber}`;
  return {
    release_channel: channel,
    version,
    tag: `v${version}`,
    name: `T3 Code ${PRERELEASE_LABELS[channel]} ${version} (${sha.slice(0, 12)})`,
    cli_dist_tag: channel === "nightly" ? "nightly" : "",
    is_prerelease: true,
    make_latest: false,
  };
}

function stableVersion(raw) {
  const version = raw.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+([.-][0-9A-Za-z.-]+)?$/.test(version)) {
    throw new Error(`Invalid release version: ${raw}`);
  }
  const isPrerelease = !/^\d+\.\d+\.\d+$/.test(version);
  return {
    release_channel: "stable",
    version,
    tag: `v${version}`,
    name: `T3 Code v${version}`,
    cli_dist_tag: isPrerelease ? "next" : "latest",
    is_prerelease: isPrerelease,
    make_latest: !isPrerelease,
  };
}

const SERIES = {
  stable:
    /^v(\d+\.\d+\.\d+(?:-(?!(?:nightly|preview)(?:[.+]|$))[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$/,
  nightly: /^(?:nightly-)?v(\d+\.\d+\.\d+-nightly\.\d{8}\.\d+)$/,
  preview: /^(?:nightly-)?v(\d+\.\d+\.\d+-preview\.\d{8}\.\d+)$/,
};

// Semver precedence.
function compareVersions(left, right) {
  const [a, b] = [left, right].map((version) => {
    const [, core, prerelease] = /^([\d.]+)(?:-(.*))?$/.exec(version);
    return { core: core.split("."), prerelease: prerelease?.split(".") };
  });
  for (let i = 0; i < 3; i++) {
    const difference = a.core[i] - b.core[i];
    if (difference !== 0) return difference;
  }
  if (!a.prerelease || !b.prerelease) return (a.prerelease ? 0 : 1) - (b.prerelease ? 0 : 1);
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const [x, y] = [a.prerelease[i], b.prerelease[i]];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const [xNumeric, yNumeric] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (xNumeric && yNumeric) return x - y;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function previousReleaseTag({ channel, tag, tags }) {
  const version = (candidate) => SERIES[channel].exec(candidate)?.[1];
  const current = version(tag);
  if (!current) throw new Error(`Invalid ${channel} release tag '${tag}'.`);
  let previous = "";
  for (const candidate of tags) {
    const candidateVersion = version(candidate);
    if (!candidateVersion || compareVersions(candidateVersion, current) >= 0) continue;
    if (!previous || compareVersions(candidateVersion, version(previous)) > 0) previous = candidate;
  }
  return previous;
}

module.exports = { prereleaseVersion, stableVersion, previousReleaseTag };
