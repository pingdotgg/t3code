import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import { selectDownloads, macCopy, repository, releasePageUrl } from "./releases.mjs";

const url = (name) => `https://github.com/${repository}/releases/download/v9.0.0/${name}`;
const release = (names) => ({
  tag_name: "v9.0.0",
  assets: names.map((name) => ({ name, browser_download_url: url(name) })),
});

NodeTest.test("selects installers by platform, not the first asset or an update file", () => {
  const selected = selectDownloads(
    release([
      "SimplyCode-9.0.0-x64.exe.blockmap",
      "SimplyCode-9.0.0-arm64.exe",
      "SimplyCode-9.0.0-arm64.dmg",
      "SimplyCode-9.0.0-x64.dmg",
      "SimplyCode-9.0.0-x64.exe",
      "t3-9.0.0-win32-x64.zip",
    ]),
  );
  NodeAssert.equal(selected.windows, url("SimplyCode-9.0.0-x64.exe"));
  NodeAssert.equal(selected["mac-arm64"], url("SimplyCode-9.0.0-arm64.dmg"));
  NodeAssert.equal(selected["mac-x64"], url("SimplyCode-9.0.0-x64.dmg"));
  NodeAssert.equal(macCopy(selected).status, "PREVIEW AVAILABLE");
});

NodeTest.test("the verified release snapshot never fabricates macOS assets", async () => {
  const snapshot = JSON.parse(
    await NodeFSP.readFile(new URL("./release.json", import.meta.url), "utf8"),
  );
  const selected = selectDownloads(snapshot);
  const downloadBase = `https://github.com/${repository}/releases/download/${snapshot.tag_name}`;
  NodeAssert.equal(
    selected.windows,
    `${downloadBase}/SimplyCode-${snapshot.tag_name.slice(1)}-x64.exe`,
  );
  NodeAssert.equal(
    selected["mac-arm64"],
    `${downloadBase}/SimplyCode-${snapshot.tag_name.slice(1)}-arm64.dmg`,
  );
  NodeAssert.equal(selected["mac-x64"], undefined);
  NodeAssert.equal(macCopy(selected).status, "PREVIEW AVAILABLE");
});

NodeTest.test("a single Mac architecture does not enable the other one", () => {
  const selected = selectDownloads(release(["SimplyCode-9.0.0-arm64.dmg"]));
  NodeAssert.equal(selected["mac-arm64"], url("SimplyCode-9.0.0-arm64.dmg"));
  NodeAssert.equal(selected["mac-x64"], undefined);
  NodeAssert.equal(selected.windows, undefined);
});

NodeTest.test("the generated site links the Intel DMG for an Intel-only release", async () => {
  const mac = "SimplyCode-9.0.0-x64.dmg";
  const fixture = release(["SimplyCode-9.0.0-x64.exe", mac]);
  NodeChildProcess.execFileSync(process.execPath, [
    "--input-type=module",
    "--eval",
    `globalThis.fetch = async () => Response.json(${JSON.stringify(fixture)});
     process.argv.push("--refresh");
     await import(${JSON.stringify(new URL("./build.mjs", import.meta.url).href)});`,
  ]);
  const html = await NodeFSP.readFile(new URL("./dist/index.html", import.meta.url), "utf8");
  NodeAssert.ok(html.includes(`data-download="mac-x64" href="${url(mac)}"`));
  NodeAssert.ok(html.includes('data-download="mac-arm64" aria-disabled="true"'));
});

NodeTest.test(
  "generated notes and checksums stay on the installers' release when refresh is unavailable",
  async () => {
    await import("./build.mjs");
    const snapshot = JSON.parse(
      await NodeFSP.readFile(new URL("./release.json", import.meta.url), "utf8"),
    );
    const html = await NodeFSP.readFile(new URL("./dist/index.html", import.meta.url), "utf8");
    const links = [...html.matchAll(/data-release href="([^"]+)"/g)].map((match) => match[1]);
    NodeAssert.equal(links.length, 3);
    NodeAssert.deepEqual(links, Array(3).fill(releasePageUrl(snapshot)));
    const selected = selectDownloads(snapshot);
    NodeAssert.ok(html.includes(`data-download="windows" href="${selected.windows}"`));
    NodeAssert.ok(html.includes(`data-download="mac-arm64" href="${selected["mac-arm64"]}"`));
    NodeAssert.ok(html.includes('data-download="mac-x64" aria-disabled="true"'));
    NodeAssert.doesNotMatch(
      html,
      /href="https:\/\/github\.com\/kodji7202-code\/simplycode\/releases\/latest"/,
    );
  },
);

NodeTest.test("does not link untrusted asset hosts, other repositories, or malformed data", () => {
  const data = release(["SimplyCode-9.0.0-x64.exe"]);
  for (const unsafe of [
    "javascript:alert(1)",
    "https://example.com/file.exe",
    "https://github.com/other/repo/releases/download/v9/file.exe",
  ]) {
    data.assets[0].browser_download_url = unsafe;
    NodeAssert.equal(selectDownloads(data).windows, undefined);
  }
  NodeAssert.throws(() => selectDownloads({}), /Invalid GitHub release/);
});
