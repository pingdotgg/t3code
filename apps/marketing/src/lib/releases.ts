const REPO = "pingdotgg/t3code";

export const RELEASES_URL = `https://github.com/${REPO}/releases`;
export const NIGHTLY_RELEASES_URL = `${RELEASES_URL}?q=nightly&expanded=true`;

const LATEST_API_URL = `https://api.github.com/repos/${REPO}/releases/latest`;
// GitHub's latest endpoint excludes prereleases; the newest nightly comes from the ordered release list.
const LIST_API_URL = `https://api.github.com/repos/${REPO}/releases?per_page=10`;

export type ReleaseChannel = "stable" | "nightly";

export function withChannel(href: string, channel: ReleaseChannel): string {
  const url = new URL(href, "https://t3.codes");
  if (channel === "nightly") url.searchParams.set("channel", "nightly");
  else url.searchParams.delete("channel");
  return `${url.pathname}${url.search}${url.hash}`;
}

export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

export interface Release {
  tag_name: string;
  html_url: string;
  published_at: string;
  assets: ReleaseAsset[];
}

const CACHE_TTL_MS = 15 * 60 * 1000;
const NIGHTLY_TAG_MARKER = "-nightly.";

function cacheKey(channel: ReleaseChannel) {
  return `t3code-${channel}-release`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function parseAsset(value: unknown): ReleaseAsset | null {
  if (!isRecord(value)) return null;
  const { name, browser_download_url } = value;
  if (typeof name !== "string" || name.length === 0) return null;
  if (!isHttpsUrl(browser_download_url)) return null;
  return { name, browser_download_url };
}

// Returns a sanitized release (malformed assets dropped), or null when the entry is not
// a usable, published release with at least one valid download asset.
function parseRelease(value: unknown): Release | null {
  if (!isRecord(value)) return null;
  if (value.draft === true) return null;
  const { tag_name, html_url, published_at, assets } = value;
  if (typeof tag_name !== "string" || tag_name.trim().length === 0) return null;
  if (!isHttpsUrl(html_url)) return null;
  if (typeof published_at !== "string" || !Number.isFinite(Date.parse(published_at))) return null;
  if (!Array.isArray(assets)) return null;
  const validAssets = assets.flatMap((asset) => {
    const parsed = parseAsset(asset);
    return parsed ? [parsed] : [];
  });
  if (validAssets.length === 0) return null;
  return { tag_name: tag_name.trim(), html_url, published_at, assets: validAssets };
}

function isNightlyRelease(release: Release): boolean {
  return release.tag_name.includes(NIGHTLY_TAG_MARKER);
}

function evictCache(key: string) {
  try {
    sessionStorage.removeItem(key);
  } catch {}
}

function readCachedRelease(channel: ReleaseChannel): Release | null {
  const key = cacheKey(channel);
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(key);
  } catch {
    return null;
  }
  if (raw === null) return null;

  let release: Release | null = null;
  try {
    const entry: unknown = JSON.parse(raw);
    if (isRecord(entry)) {
      const { cachedAt } = entry;
      const age = typeof cachedAt === "number" ? Date.now() - cachedAt : Number.NaN;
      if (Number.isFinite(age) && age >= 0 && age < CACHE_TTL_MS) {
        release = parseRelease(entry.release);
        if (release && channel === "nightly" && !isNightlyRelease(release)) release = null;
      }
    }
  } catch {
    release = null;
  }
  if (!release) evictCache(key);
  return release;
}

function writeCachedRelease(channel: ReleaseChannel, release: Release) {
  try {
    sessionStorage.setItem(cacheKey(channel), JSON.stringify({ cachedAt: Date.now(), release }));
  } catch {}
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GitHub API responded ${response.status}`);
  return response.json();
}

async function fetchStable(): Promise<Release> {
  const release = parseRelease(await fetchJson<unknown>(LATEST_API_URL));
  if (!release) throw new Error("Latest release is not a valid published release");
  return release;
}

async function fetchNightly(): Promise<Release> {
  const list = await fetchJson<unknown>(LIST_API_URL);
  if (!Array.isArray(list)) throw new Error("Unexpected GitHub releases response");
  for (const entry of list) {
    const release = parseRelease(entry);
    if (release && isNightlyRelease(release)) return release;
  }
  throw new Error("No valid nightly release in the latest page");
}

export async function fetchLatestRelease(channel: ReleaseChannel = "stable"): Promise<Release> {
  const cached = readCachedRelease(channel);
  if (cached) return cached;

  const release = channel === "nightly" ? await fetchNightly() : await fetchStable();
  writeCachedRelease(channel, release);
  return release;
}

// A load superseded by a newer one resolves undefined, even for the same channel.
export function createLatestReleaseLoader() {
  let latest = 0;
  return async (channel: ReleaseChannel): Promise<Release | undefined> => {
    const load = ++latest;
    try {
      const release = await fetchLatestRelease(channel);
      return load === latest ? release : undefined;
    } catch (error) {
      if (load === latest) throw error;
    }
  };
}
