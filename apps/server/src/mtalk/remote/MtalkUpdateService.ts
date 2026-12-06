// @effect-diagnostics globalFetch:off
// @effect-diagnostics globalFetchInEffect:off
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Spawning detached macOS app-bundle swap helper and tar extraction.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 verification of downloaded GitHub Release archive.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Reading bundled build info and staging update archive.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path joins for update staging.
import * as NodePath from "node:path";

import {
  MtalkRemoteError,
  type MtalkBuildInfo,
  type MtalkUpdateApplyInput,
  type MtalkUpdateApplyResult,
  type MtalkUpdateCheckResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const MTALK_BUILD_INFO_FILENAME = "mtalk-build-info.json";
const DEFAULT_MTALK_RELEASE_REPO = "markwai/mTalk";
const MAC_APP_PATH = "/Applications/mTalk.app";

export interface BundledMtalkBuildInfo extends MtalkBuildInfo {
  readonly githubClientId: string | null;
}

interface RawBuildInfoFile {
  readonly releaseTag?: unknown;
  readonly commit?: unknown;
  readonly builtAt?: unknown;
  readonly releaseRepo?: unknown;
  readonly arch?: unknown;
  readonly githubClientId?: unknown;
}

function normalizeArch(rawArch: string): string {
  if (rawArch === "arm64" || rawArch === "aarch64") return "arm64";
  if (rawArch === "x64" || rawArch === "x86_64") return "x64";
  return rawArch;
}

function canSelfUpdateMacApp(platform: string): boolean {
  if (platform !== "darwin") return false;
  try {
    if (!NodeFS.existsSync(MAC_APP_PATH)) return false;
    NodeFS.accessSync("/Applications", NodeFS.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function readAboutBuildInfo() {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const packagedResources = import.meta.url.match(
    /^(file:\/\/.*\.app\/Contents\/Resources)\//,
  )?.[1];
  const path = resourcesPath?.trim()
    ? NodePath.join(resourcesPath, MTALK_BUILD_INFO_FILENAME)
    : packagedResources
      ? decodeURIComponent(new URL(`${packagedResources}/${MTALK_BUILD_INFO_FILENAME}`).pathname)
      : null;
  let raw: RawBuildInfoFile | null = null;
  if (path) {
    try {
      raw = JSON.parse(NodeFS.readFileSync(path, "utf8")) as RawBuildInfoFile;
    } catch {
      // About identifies only this running bundle, never an installed fallback.
    }
  }
  return {
    commit: typeof raw?.commit === "string" && raw.commit.trim() ? raw.commit.trim() : null,
    builtAt: typeof raw?.builtAt === "string" && raw.builtAt.trim() ? raw.builtAt.trim() : null,
  };
}

export function readBundledBuildInfo(): BundledMtalkBuildInfo {
  const platform = HostProcess.Platform.defaultValue();
  const arch = normalizeArch(HostProcess.Architecture.defaultValue());
  const candidates: Array<string> = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.trim()) {
    candidates.push(NodePath.join(resourcesPath, MTALK_BUILD_INFO_FILENAME));
  }
  if (platform === "darwin") {
    candidates.push(
      NodePath.join(MAC_APP_PATH, "Contents", "Resources", MTALK_BUILD_INFO_FILENAME),
    );
  }

  let raw: RawBuildInfoFile | null = null;
  for (const candidate of candidates) {
    try {
      if (!NodeFS.existsSync(candidate)) continue;
      raw = JSON.parse(NodeFS.readFileSync(candidate, "utf8")) as RawBuildInfoFile;
      break;
    } catch {
      // Ignore unreadable candidate and continue fallback chain.
    }
  }

  const releaseRepo =
    (typeof raw?.releaseRepo === "string" && raw.releaseRepo.trim()) ||
    process.env.MTALK_RELEASE_REPO?.trim() ||
    DEFAULT_MTALK_RELEASE_REPO;

  const githubClientId =
    process.env.MTALK_GITHUB_CLIENT_ID?.trim() ||
    (typeof raw?.githubClientId === "string" && raw.githubClientId.trim()
      ? raw.githubClientId.trim()
      : null);

  return {
    releaseTag:
      typeof raw?.releaseTag === "string" && raw.releaseTag.trim() ? raw.releaseTag.trim() : null,
    commit: typeof raw?.commit === "string" && raw.commit.trim() ? raw.commit.trim() : null,
    builtAt: typeof raw?.builtAt === "string" && raw.builtAt.trim() ? raw.builtAt.trim() : null,
    releaseRepo,
    arch: typeof raw?.arch === "string" && raw.arch.trim() ? normalizeArch(raw.arch.trim()) : arch,
    platform,
    canSelfUpdate: canSelfUpdateMacApp(platform),
    githubClientId,
  };
}

interface GitHubReleaseAsset {
  readonly name?: string;
  readonly browser_download_url?: string;
}

interface GitHubReleaseResponse {
  readonly tag_name?: string;
  readonly name?: string;
  readonly body?: string;
  readonly published_at?: string;
  readonly html_url?: string;
  readonly assets?: ReadonlyArray<GitHubReleaseAsset>;
}

export function parseSha256Sums(content: string, filename: string): string | null {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(trimmed);
    if (match?.[1] && match[2]?.trim() === filename) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

async function fetchGitHubRelease(
  releaseRepo: string,
  tag?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubReleaseResponse> {
  const endpoint = tag
    ? `https://api.github.com/repos/${releaseRepo}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${releaseRepo}/releases/latest`;
  const response = await fetchImpl(endpoint, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "mTalk-Updater",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (response.status === 404) {
    throw new Error(
      tag
        ? `Release "${tag}" was not found on ${releaseRepo}.`
        : `No GitHub Releases found on ${releaseRepo} yet.`,
    );
  }
  if (!response.ok) {
    throw new Error(`GitHub Releases check failed (${response.status}).`);
  }
  return (await response.json()) as GitHubReleaseResponse;
}

function buildUpdateCheckResult(
  current: BundledMtalkBuildInfo,
  release: GitHubReleaseResponse,
  checkedAt: string,
): MtalkUpdateCheckResult {
  const archiveName = `mTalk-darwin-${current.arch}.tar.gz`;
  const assets = release.assets ?? [];
  const archiveAsset = assets.find((a) => a.name === archiveName);
  const checksumsAsset = assets.find((a) => a.name === "SHA256SUMS");
  const latestTag = release.tag_name?.trim() || null;
  const assetUrl = archiveAsset?.browser_download_url?.trim() || null;
  const checksumsUrl = checksumsAsset?.browser_download_url?.trim() || null;
  const updateAvailable = Boolean(
    latestTag && assetUrl && checksumsUrl && latestTag !== current.releaseTag,
  );
  return {
    current: {
      releaseTag: current.releaseTag,
      commit: current.commit,
      builtAt: current.builtAt,
      releaseRepo: current.releaseRepo,
      arch: current.arch,
      platform: current.platform,
      canSelfUpdate: current.canSelfUpdate,
    },
    latestTag,
    latestTitle: release.name?.trim() || latestTag,
    latestPublishedAt: release.published_at?.trim() || null,
    latestNotes: release.body?.trim() || null,
    releaseUrl: release.html_url?.trim() || null,
    assetUrl,
    checksumsUrl,
    updateAvailable,
    checkedAt,
  };
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function downloadToFile(url: string, destPath: string): Promise<string> {
  const response = await fetch(url, {
    headers: { "User-Agent": "mTalk-Updater" },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`Download failed (${response.status}) for ${url}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  NodeFS.writeFileSync(destPath, buffer);
  return NodeCrypto.createHash("sha256").update(buffer).digest("hex").toLowerCase();
}

export interface MtalkUpdateServiceShape {
  readonly check: () => Effect.Effect<MtalkUpdateCheckResult, MtalkRemoteError>;
  readonly apply: (
    input: MtalkUpdateApplyInput,
  ) => Effect.Effect<MtalkUpdateApplyResult, MtalkRemoteError>;
}

export class MtalkUpdateService extends Context.Service<
  MtalkUpdateService,
  MtalkUpdateServiceShape
>()("t3/mtalk/remote/MtalkUpdateService") {}

function make(): MtalkUpdateServiceShape {
  const check: MtalkUpdateServiceShape["check"] = Effect.fn("MtalkUpdateService.check")(
    function* () {
      const current = readBundledBuildInfo();
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const release = yield* Effect.tryPromise({
        try: () => fetchGitHubRelease(current.releaseRepo),
        catch: (cause) =>
          new MtalkRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      return buildUpdateCheckResult(current, release, checkedAt);
    },
  );

  const apply: MtalkUpdateServiceShape["apply"] = Effect.fn("MtalkUpdateService.apply")(
    function* (input) {
      const current = readBundledBuildInfo();
      if (!current.canSelfUpdate) {
        return yield* new MtalkRemoteError({
          message:
            "In-app self-update is only available for macOS /Applications/mTalk.app installations.",
        });
      }

      const release = yield* Effect.tryPromise({
        try: () => fetchGitHubRelease(current.releaseRepo, input.tag),
        catch: (cause) =>
          new MtalkRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const checkResult = buildUpdateCheckResult(current, release, checkedAt);
      if (!checkResult.latestTag || !checkResult.assetUrl || !checkResult.checksumsUrl) {
        return yield* new MtalkRemoteError({
          message: `Release does not contain mTalk-darwin-${current.arch}.tar.gz and SHA256SUMS.`,
        });
      }

      const archiveName = `mTalk-darwin-${current.arch}.tar.gz`;
      const targetTag = checkResult.latestTag;

      yield* Effect.tryPromise({
        try: async () => {
          const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-update-"));
          try {
            const checksumsResp = await fetch(checkResult.checksumsUrl!, {
              headers: { "User-Agent": "mTalk-Updater" },
              redirect: "follow",
            });
            if (!checksumsResp.ok) {
              throw new Error(`Failed to fetch SHA256SUMS (${checksumsResp.status}).`);
            }
            const checksumsText = await checksumsResp.text();
            const expectedSha = parseSha256Sums(checksumsText, archiveName);
            if (!expectedSha) {
              throw new Error(`SHA256SUMS did not list ${archiveName}.`);
            }

            const archivePath = NodePath.join(tmpDir, archiveName);
            const actualSha = await downloadToFile(checkResult.assetUrl!, archivePath);
            if (actualSha !== expectedSha) {
              throw new Error(
                `Checksum mismatch for ${archiveName}. Expected ${expectedSha}, got ${actualSha}.`,
              );
            }

            NodeChildProcess.execFileSync("tar", ["-xzf", archivePath, "-C", tmpDir], {
              stdio: "ignore",
            });
            const extractedApp = NodePath.join(tmpDir, "mTalk.app");
            if (!NodeFS.existsSync(NodePath.join(extractedApp, "Contents", "MacOS", "mTalk"))) {
              throw new Error("Downloaded archive did not contain a valid mTalk.app bundle.");
            }

            const swapScriptPath = NodePath.join(tmpDir, "swap-mtalk.sh");
            const scriptContent = [
              "#!/bin/sh",
              "set -eu",
              "sleep 0.8",
              `osascript -e 'tell application id "com.markwai.mtalk" to quit' >/dev/null 2>&1 || true`,
              "i=0",
              'while [ "$i" -lt 32 ]; do',
              '  pgrep -f "/Applications/mTalk.app/Contents/MacOS/mTalk" >/dev/null 2>&1 || break',
              "  sleep 0.25",
              "  i=$((i + 1))",
              "done",
              'pkill -f "/Applications/mTalk.app/Contents/MacOS/mTalk" >/dev/null 2>&1 || true',
              "sleep 0.5",
              `rm -rf ${shellSingleQuote(MAC_APP_PATH)}`,
              `ditto ${shellSingleQuote(extractedApp)} ${shellSingleQuote(MAC_APP_PATH)}`,
              `xattr -cr ${shellSingleQuote(MAC_APP_PATH)}`,
              `env -u ELECTRON_RUN_AS_NODE open -a ${shellSingleQuote(MAC_APP_PATH)}`,
              `rm -rf ${shellSingleQuote(tmpDir)}`,
              "",
            ].join("\n");
            NodeFS.writeFileSync(swapScriptPath, scriptContent, { mode: 0o700 });

            const child = NodeChildProcess.spawn("/bin/sh", [swapScriptPath], {
              detached: true,
              stdio: "ignore",
            });
            child.unref();
          } catch (err) {
            NodeFS.rmSync(tmpDir, { recursive: true, force: true });
            throw err;
          }
        },
        catch: (cause) =>
          new MtalkRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });

      return {
        started: true,
        targetTag,
        message: `Verified ${targetTag}. Restarting mTalk to install update...`,
      };
    },
  );

  return MtalkUpdateService.of({ check, apply });
}

export const layer = Layer.sync(MtalkUpdateService, make);
