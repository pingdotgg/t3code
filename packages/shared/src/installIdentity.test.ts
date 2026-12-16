import { describe, expect, it } from "@effect/vitest";

import {
  FORK_ATTRIBUTION,
  FORK_LINKS,
  INSTALL_IDENTITY,
  brandEdits,
  brandText,
  findUpstreamBrandLeaks,
} from "./installIdentity.ts";

const UPSTREAM = ["T3", "Code"].join(" ");
const UPSTREAM_CONNECT = ["T3", "Connect"].join(" ");
const SITE = ["https://t3", "codes"].join(".");
const FORMER = ["Tru", "Code"].join("");

describe("INSTALL_IDENTITY", () => {
  it("shows TruHub while existing installs keep their data, keychain item, links and updates", () => {
    expect(INSTALL_IDENTITY.productName).toBe("TruHub");
    expect(INSTALL_IDENTITY).toMatchObject({
      homeDirName: ".trucode",
      cliBinName: "trucode",
      appId: "com.trulyfree.trucode",
      urlScheme: "trucode",
      devUrlScheme: "trucode-dev",
      userDataDirName: "trucode",
      devUserDataDirName: "trucode-dev",
      serviceName: "trucode",
      launchdLabel: "com.trulyfree.trucode.service",
      releaseRepository: "Truly-Free-Inc/t3code",
    });
  });
});

describe("brandText", () => {
  it("renames the product and its remote-access feature", () => {
    expect(brandText(`${UPSTREAM} settings. Sign in to ${UPSTREAM_CONNECT}.`)).toBe(
      "TruHub settings. Sign in to TruHub Connect.",
    );
  });

  it("lists each rewrite at its place in the original text", () => {
    const text = `x ${UPSTREAM} y ${SITE}/download`;
    expect(brandEdits(text)).toEqual([
      { start: 2, end: 2 + UPSTREAM.length, text: "TruHub" },
      { start: text.indexOf(SITE), end: text.length, text: FORK_LINKS.download },
    ]);
    expect(brandEdits("nothing to brand")).toEqual([]);
  });

  it("sends official download, install and docs links to this fork", () => {
    expect(brandText(`curl -fsSL ${SITE}/install.sh | sh`)).toBe(
      `curl -fsSL ${FORK_LINKS.installSh} | sh`,
    );
    expect(brandText(`irm ${SITE}/install.ps1 | iex`)).toBe(`irm ${FORK_LINKS.installPs1} | iex`);
    expect(brandText(`"${SITE}/download"`)).toBe(`"${FORK_LINKS.download}"`);
    expect(brandText(`${SITE}/docs/custom-frontends`)).toBe(
      `${FORK_LINKS.repository}/blob/main/docs/user/custom-frontends.md`,
    );
    expect(brandText(`${SITE}/terms-of-service#liability`)).toBe(FORK_LINKS.license);
    expect(brandText(`Created in [${UPSTREAM}](${SITE}).`)).toBe(
      `Created in [TruHub](${FORK_LINKS.repository}).`,
    );
  });

  it("leaves the hosted app and unrelated hosts alone", () => {
    const hosted = `${["https://app", "t3", "codes"].join(".")}/pair`;
    expect(brandText(hosted)).toBe(hosted);
    expect(brandText("https://t3.codesign.example")).toBe("https://t3.codesign.example");
    for (const url of [`${SITE}:443/docs`, `${SITE}?q=1`, `${SITE}#top`, `${SITE}/`]) {
      expect(brandText(url)).toBe(url);
    }
  });

  it("keeps the attribution line factual", () => {
    expect(FORK_ATTRIBUTION).toContain(UPSTREAM);
    expect(brandText(`About: ${FORK_ATTRIBUTION} ${UPSTREAM}`)).toBe(
      `About: ${FORK_ATTRIBUTION} TruHub`,
    );
  });
});

describe("findUpstreamBrandLeaks", () => {
  it("reports upstream names and official site links", () => {
    const leaks = findUpstreamBrandLeaks(
      `a("${UPSTREAM} updates.");b("${SITE}/privacy-policy");c("${UPSTREAM_CONNECT} devices")`,
    );
    expect(leaks.map((leak) => leak.match)).toEqual([
      UPSTREAM,
      `${SITE}/privacy-policy`,
      UPSTREAM_CONNECT,
    ]);
  });

  it("allows the attribution line and functional endpoints", () => {
    const hosted = ["https://app", "t3", "codes"].join(".");
    expect(
      findUpstreamBrandLeaks(
        `x="${FORK_ATTRIBUTION}";y="${hosted}/pair";z="${SITE}/schema/t3.json"`,
      ),
    ).toEqual([]);
  });

  it("reports this fork's former name, but not install ids that keep it", () => {
    const leaks = findUpstreamBrandLeaks(
      `a("Open ${FORMER}.");b("~/.trucode");c("trucode://new");d("com.trulyfree.trucode");` +
        `e("com.trulyfree.${FORMER}.desktop");f(read${FORMER}Env);g("${FORMER}'s card")`,
    );
    expect(leaks.map((leak) => leak.match)).toEqual([FORMER, FORMER]);
  });

  it("finds nothing in branded text", () => {
    expect(findUpstreamBrandLeaks(brandText(`${UPSTREAM} ${SITE}/download`))).toEqual([]);
  });
});
