import { describe, expect, it } from "vite-plus/test";

import {
  selectTheHubRelease,
  theHubReleaseFromManifest,
  type GitHubReleaseListing,
} from "./theHubRelease.ts";

// v0.3.19's latest-mac.yml, trimmed.
const manifest = (prefix: string, version: string) => `version: '${version}'
files:
  - url: ${prefix}-${version}-arm64.zip
    sha512: hqIPm0pgM+uCfV14mg0NScVGfP39Na0i7kE0RvDcBGGZ6wIg1fXxSvsLM50rCOt4alP1jTUrOEQDCaWjacJfWw==
    size: 240019388
  - url: ${prefix}-${version}-x64.zip
    sha512: jF53ZM+sBNU06z3noOz4/5E2DBppXP6Gk7p9GR0U/oNS5ybHUEcrnmZeCjR72SJybzdTjygxAAJNVeLCh1h0iA==
    size: 236782730
releaseDate: '2026-12-19T18:47:30.629Z'
`;

describe("theHubReleaseFromManifest", () => {
  it("reads The Hub's version and ignores TruHub's manifests", () => {
    expect(theHubReleaseFromManifest(manifest("TheHub", "0.4.0"))).toEqual({ version: "0.4.0" });
    expect(theHubReleaseFromManifest(manifest("TruHub", "0.3.19"))).toBeUndefined();
  });
});

const release = (
  tag: string,
  assets: ReadonlyArray<string>,
  flags: { readonly draft?: boolean; readonly prerelease?: boolean } = {},
): GitHubReleaseListing[number] => ({
  tag_name: tag,
  draft: flags.draft ?? false,
  prerelease: flags.prerelease ?? false,
  assets: assets.map((name) => ({ name })),
});

const truHub = (version: string) =>
  release(`v${version}`, [
    "latest-mac.yml",
    `TruHub-${version}-arm64.zip`,
    "TruHub-x86_64.AppImage",
  ]);
const theHub = (version: string, flags?: Parameters<typeof release>[2]) =>
  release(
    `v${version}`,
    ["latest-mac.yml", `TheHub-${version}-arm64.zip`, `TheHub-${version}-x64.zip`],
    flags,
  );

describe("selectTheHubRelease", () => {
  it("finds nothing while only TruHub releases exist", () => {
    expect(selectTheHubRelease([truHub("0.3.20"), truHub("0.3.19")])).toBeUndefined();
  });

  it("picks the newest published The Hub release, whatever the listing order", () => {
    expect(
      selectTheHubRelease([truHub("0.3.20"), theHub("0.4.0"), theHub("0.4.1"), truHub("0.3.19")]),
    ).toEqual({ version: "0.4.1" });
  });

  it("ignores drafts and prereleases", () => {
    expect(
      selectTheHubRelease([
        theHub("0.4.2", { draft: true }),
        theHub("0.4.1", { prerelease: true }),
        theHub("0.4.0"),
      ]),
    ).toEqual({ version: "0.4.0" });
    expect(selectTheHubRelease([theHub("0.4.0", { draft: true })])).toBeUndefined();
  });
});
