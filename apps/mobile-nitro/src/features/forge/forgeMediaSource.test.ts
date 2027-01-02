import { hrefsBySignedUrl, tappedImageIndex } from "@t3tools/client-runtime/markdown-images";
import { splitPullRequestBody } from "@t3tools/client-runtime/pull-request-markdown";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  extractInlineMarkdownImageUrls,
  markdownReferenceDefinitions,
  rewriteInlineMarkdownImageUrls,
} from "../markdown/markdownDocument.ts";
import {
  forgeGalleryIndex,
  forgeImageGallery,
  forgeMediaSource,
  forgeMediaUri,
} from "./forgeMediaSource.ts";

describe("forgeMediaSource", () => {
  it("falls back to direct URL when unproxied or when server signing fails", () => {
    const location = {
      environmentId: EnvironmentId.make("env-1"),
      cwd: "/repo",
      repository: "owner/repo",
    };
    expect(forgeMediaSource("https://example.com/pic.png", location)).toEqual({
      url: "https://example.com/pic.png",
    });

    expect(forgeMediaUri("https://example.com/pic.png", true, { _tag: "Failure" })).toEqual({
      uri: "https://example.com/pic.png",
      proxied: false,
      unavailable: false,
    });

    expect(
      forgeMediaUri("https://github.com/user-attachments/assets/abc", true, {
        _tag: "Success",
        url: "https://env/signed/abc",
        expiresAt: 1_700_000_000_000,
        imageDimensions: undefined,
      }),
    ).toEqual({
      uri: "https://env/signed/abc",
      proxied: true,
      unavailable: false,
    });
  });

  it("loads protocol-relative forge media over https", () => {
    const location = { environmentId: EnvironmentId.make("env-1"), cwd: "/repo" };
    const url = "//github.com/user-attachments/assets/abc";
    const source = forgeMediaSource(url, location);
    expect("resource" in source).toBe(true);
    expect(source).toEqual(forgeMediaSource(`https:${url}`, location));
    expect(forgeMediaUri(url, false, { _tag: "Failure" }).uri).toBe(`https:${url}`);

    expect(forgeMediaSource("///repo/pic.png", location)).toEqual({ url: "///repo/pic.png" });
    expect(forgeMediaUri("///repo/pic.png", false, { _tag: "Failure" }).uri).toBe(
      "///repo/pic.png",
    );
  });

  it("groups the img tags GitHub writes for dropped images with attachments, in order", () => {
    const urls = ["first", "second", "third"].map(
      (name) => `https://github.com/user-attachments/assets/${name}`,
    );
    const body = `<img alt="First" src="${urls[0]}" />\n\n![Second](${urls[1]})\n\n<img src="${urls[2]}">`;
    const keep = (url: string) => url;
    const location = { environmentId: EnvironmentId.make("env-1"), cwd: "/repo" };
    const gallery = forgeImageGallery(
      splitPullRequestBody(body, markdownReferenceDefinitions, keep),
      location,
      keep,
    );
    expect(urls.map((url) => forgeGalleryIndex(gallery, url))).toEqual([0, 1, 2]);
  });

  it("opens a signed image tapped in an HTML list at its gallery page", () => {
    const urls = ["a", "b"].map((name) => `https://raw.githubusercontent.com/o/r/main/${name}.png`);
    const body = urls.map((url) => `- <img src="${url}">`).join("\n");
    const keep = (url: string) => url;
    const location = { environmentId: EnvironmentId.make("env-1"), cwd: "/repo" };
    const segments = splitPullRequestBody(body, markdownReferenceDefinitions, keep);
    const gallery = forgeImageGallery(segments, location, keep);
    expect(gallery.items).toHaveLength(2);

    const signed = new Map(urls.map((url, index) => [url, `https://env/signed/${index}`]));
    const taps = extractInlineMarkdownImageUrls(rewriteInlineMarkdownImageUrls(body, signed));
    expect(taps).toEqual([...signed.values()]);
    const hrefs = hrefsBySignedUrl(signed);
    expect(taps.map((url) => tappedImageIndex(gallery.indexByUrl, hrefs.get(url)!))).toEqual([
      0, 1,
    ]);
  });

  it("opens a tapped image that is not a gallery page on its own", () => {
    const first = "https://github.com/user-attachments/assets/first";
    const second = "https://github.com/user-attachments/assets/second";
    const gallery = {
      items: [{ title: "first" }, { title: "second" }],
      indexByUrl: new Map([
        [first, 0],
        [second, 1],
      ]),
    };
    expect(forgeGalleryIndex(gallery, second)).toBe(1);
    expect(forgeGalleryIndex(gallery, "https://example.com/inline.png")).toBeUndefined();
    expect(forgeGalleryIndex({ ...gallery, items: [{ title: "first" }] }, first)).toBeUndefined();
  });
});
