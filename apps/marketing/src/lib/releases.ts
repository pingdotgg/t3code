import { GITHUB_REPOSITORY, GITHUB_REPOSITORY_URL } from "./site";

export const RELEASES_URL = `${GITHUB_REPOSITORY_URL}/releases`;
export const NIGHTLY_RELEASES_URL = `${RELEASES_URL}?q=nightly&expanded=true`;

const LATEST_API_URL = `https://api.github.com/repos/${GITHUB_REPOSITORY}/releases/latest`;
// GitHub's latest endpoint excludes prereleases; the newest nightly comes from the ordered release list.
const LIST_API_URL = `https://api.github.com/repos/${GITHUB_REPOSITORY}/releases?per_page=10`;

export type ReleaseChannel = "stable" | "nightly";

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

type ReleaseAssetLink = Pick<HTMLAnchorElement, "dataset" | "setAttribute" | "removeAttribute">;

export function updateReleaseAssetLinks(
  links: Iterable<ReleaseAssetLink>,
  assets: readonly ReleaseAsset[] = [],
  fallback?: string,
) {
  for (const link of links) {
    const asset = link.dataset.asset;
    const url = asset
      ? (assets.find((entry) => entry.name.endsWith(`-${asset}`))?.browser_download_url ?? fallback)
      : undefined;
    if (url) {
      link.setAttribute("href", url);
      link.removeAttribute("aria-disabled");
    } else {
      link.removeAttribute("href");
      link.setAttribute("aria-disabled", "true");
    }
  }
}

function cacheKey(channel: ReleaseChannel) {
  return `${GITHUB_REPOSITORY}-${channel}-release`;
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GitHub API responded ${response.status}`);
  return response.json();
}

async function fetchStable(): Promise<Release> {
  return fetchJson(LATEST_API_URL);
}

async function fetchNightly(): Promise<Release> {
  const list = await fetchJson<Release[]>(LIST_API_URL);
  const nightly = Array.isArray(list)
    ? list.find((release) => release.tag_name?.includes("-nightly."))
    : undefined;
  if (!nightly) throw new Error("No nightly release in the latest page");
  return nightly;
}

export async function fetchLatestRelease(channel: ReleaseChannel = "stable"): Promise<Release> {
  const key = cacheKey(channel);
  const cached = sessionStorage.getItem(key);
  if (cached) return JSON.parse(cached);

  const data = channel === "nightly" ? await fetchNightly() : await fetchStable();

  if (data?.assets) {
    sessionStorage.setItem(key, JSON.stringify(data));
  }

  return data;
}
