// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-fetch, effecttsgo/global-date -- Standalone zero-dep operator CLI script.
/** Prints Cue install pings alongside GitHub Releases download counts and 14-day traffic. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const DEFAULT_STATS_URL = "https://stats.cue.heyparley.app/stats";
const GITHUB_REPO = "ImLukeF/cue";
const MELBOURNE_FORMATTER = new Intl.DateTimeFormat("en-AU", {
  timeZone: "Australia/Melbourne",
  dateStyle: "medium",
  timeStyle: "short",
});

interface StatsResponse {
  readonly generatedAt: string;
  readonly includeInternal: boolean;
  readonly internalCount: number;
  readonly totals: {
    readonly allTime: number;
    readonly active24h: number;
    readonly active7d: number;
    readonly active30d: number;
    readonly new24h: number;
    readonly new7d: number;
    readonly new30d: number;
  };
  readonly byVersion: ReadonlyArray<{
    readonly version: string;
    readonly count: number;
    readonly active7d: number;
  }>;
  readonly byOs: ReadonlyArray<{
    readonly os: string;
    readonly arch: string;
    readonly count: number;
    readonly active7d: number;
  }>;
  readonly byMode: ReadonlyArray<{
    readonly mode: string;
    readonly count: number;
    readonly active7d: number;
  }>;
  readonly byBuildKind: ReadonlyArray<{
    readonly buildKind: string;
    readonly count: number;
    readonly active7d: number;
  }>;
}

interface GitHubRelease {
  readonly tag_name: string;
  readonly prerelease: boolean;
  readonly published_at: string;
  readonly assets: ReadonlyArray<{
    readonly name: string;
    readonly download_count: number;
  }>;
}

interface GitHubTraffic {
  readonly count: number;
  readonly uniques: number;
}

function readStatsToken(): string | undefined {
  const fromEnv = process.env.CUE_STATS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const tokenPath = NodePath.join(NodeOS.homedir(), ".config", "cue", "stats-token");
  if (!NodeFS.existsSync(tokenPath)) return undefined;
  const fromFile = NodeFS.readFileSync(tokenPath, "utf8").trim();
  return fromFile || undefined;
}

function ghJson<T>(endpoint: string): T | null {
  try {
    const stdout = NodeChildProcess.execFileSync(
      "gh",
      ["api", endpoint, ...(endpoint.endsWith("/releases") ? ["--paginate"] : [])],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return JSON.parse(stdout) as T;
  } catch {
    return null;
  }
}

async function fetchInstallStats(includeInternal: boolean): Promise<{
  readonly stats: StatsResponse | null;
  readonly note?: string;
}> {
  const token = readStatsToken();
  if (!token) {
    return {
      stats: null,
      note: "Set CUE_STATS_TOKEN or save the read token to ~/.config/cue/stats-token (see infra/stats/README.md).",
    };
  }
  const url = new URL(process.env.CUE_STATS_URL?.trim() || DEFAULT_STATS_URL);
  if (includeInternal) url.searchParams.set("includeInternal", "1");

  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return { stats: null, note: `${url.origin} returned HTTP ${response.status}.` };
    }
    return { stats: (await response.json()) as StatsResponse };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { stats: null, note: `Could not reach ${url.origin} (${message}).` };
  }
}

function summarizeGitHub() {
  const releases = ghJson<ReadonlyArray<GitHubRelease>>(`repos/${GITHUB_REPO}/releases`);
  const clones = ghJson<GitHubTraffic>(`repos/${GITHUB_REPO}/traffic/clones`);
  const views = ghJson<GitHubTraffic>(`repos/${GITHUB_REPO}/traffic/views`);

  if (releases === null) return null;

  let dmgTotal = 0;
  let zipTotal = 0;
  let linuxTotal = 0;
  const desktopReleases: Array<{
    readonly tag: string;
    readonly publishedAt: string;
    readonly dmg: number;
    readonly zip: number;
  }> = [];

  for (const release of releases) {
    let dmg = 0;
    let zip = 0;
    for (const asset of release.assets) {
      if (asset.name.endsWith(".dmg")) {
        dmg += asset.download_count;
        dmgTotal += asset.download_count;
      } else if (asset.name.endsWith(".zip")) {
        zip += asset.download_count;
        zipTotal += asset.download_count;
      } else if (asset.name.endsWith(".tar.gz")) {
        linuxTotal += asset.download_count;
      }
    }
    if (dmg > 0 || zip > 0) {
      desktopReleases.push({ tag: release.tag_name, publishedAt: release.published_at, dmg, zip });
    }
  }

  return {
    releaseCount: releases.length,
    totals: { dmg: dmgTotal, zip: zipTotal, linux: linuxTotal },
    desktopReleases,
    traffic14d: { clones, views },
  };
}

function formatMelbourne(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : `${MELBOURNE_FORMATTER.format(date)} Melbourne`;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const includeInternal = args.has("--include-internal");
  const jsonOutput = args.has("--json");

  const [{ stats, note }, github] = await Promise.all([
    fetchInstallStats(includeInternal),
    Promise.resolve(summarizeGitHub()),
  ]);

  if (jsonOutput) {
    console.log(JSON.stringify({ stats, statsNote: note, github }, null, 2));
    return;
  }

  console.log("=== Cue Install Pings ===");
  if (stats) {
    const scope = stats.includeInternal
      ? "including internal devices"
      : `excluding ${stats.internalCount} internal device(s)`;
    console.log(`Updated: ${formatMelbourne(stats.generatedAt)} (${scope})`);
    console.log(
      `Active:  24h=${stats.totals.active24h}  7d=${stats.totals.active7d}  30d=${stats.totals.active30d}  all-time=${stats.totals.allTime}`,
    );
    console.log(
      `New:     24h=${stats.totals.new24h}  7d=${stats.totals.new7d}  30d=${stats.totals.new30d}`,
    );
    if (stats.byVersion.length > 0) {
      console.log("\nVersions (7d active / total):");
      for (const row of stats.byVersion) {
        console.log(`  ${row.version.padEnd(20)} ${row.active7d} / ${row.count}`);
      }
    }
    if (stats.byOs.length > 0) {
      console.log("\nPlatforms (7d active / total):");
      for (const row of stats.byOs) {
        console.log(`  ${`${row.os} (${row.arch})`.padEnd(20)} ${row.active7d} / ${row.count}`);
      }
    }
    if (stats.byMode.length > 0) {
      console.log("\nModes (7d active / total):");
      for (const row of stats.byMode) {
        console.log(`  ${row.mode.padEnd(20)} ${row.active7d} / ${row.count}`);
      }
    }
  } else {
    console.log(`Not connected: ${note}`);
  }

  console.log("\n=== GitHub Releases & Traffic (ImLukeF/cue) ===");
  if (github) {
    console.log(
      `Totals (${github.releaseCount} releases): macOS DMG=${github.totals.dmg}  macOS ZIP=${github.totals.zip}  Linux tar.gz=${github.totals.linux}`,
    );
    if (github.desktopReleases.length > 0) {
      console.log("\nDesktop releases:");
      for (const rel of github.desktopReleases) {
        console.log(
          `  ${rel.tag.padEnd(16)} DMG=${rel.dmg}  ZIP=${rel.zip}  (${formatMelbourne(rel.publishedAt)})`,
        );
      }
    }
    const { clones, views } = github.traffic14d;
    if (clones || views) {
      console.log(
        `\n14-day traffic: clones=${clones?.count ?? "?"} (${clones?.uniques ?? "?"} unique), views=${views?.count ?? "?"} (${views?.uniques ?? "?"} unique)`,
      );
    }
  } else {
    console.log("gh CLI unavailable or not authenticated.");
  }
}

void main();
