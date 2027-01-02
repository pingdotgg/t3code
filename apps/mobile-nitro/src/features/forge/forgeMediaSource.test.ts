import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import { splitPullRequestBody } from "@t3tools/client-runtime/pull-request-markdown";
import { markdownReferenceDefinitions } from "../markdown/markdownDocument.ts";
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

  it("pages every image a body draws, as markdown or img tags, alone or in a list", () => {
    const urls = ["a", "b", "c", "d"].map(
      (name) => `https://github.com/user-attachments/assets/${name}`,
    );
    const body = [
      `<img alt="First" src="${urls[0]}" />`,
      `![Second](${urls[1]})`,
      `- ![Third](${urls[2]})\n- <img src="${urls[3]}">\n- ![Clip](https://example.org/clip.mp4)`,
    ].join("\n\n");
    const keep = (url: string) => url;
    const gallery = forgeImageGallery(
      splitPullRequestBody(body, markdownReferenceDefinitions, keep),
      { environmentId: EnvironmentId.make("env-1"), cwd: "/repo" },
      keep,
    );
    expect(gallery.items).toHaveLength(urls.length);
    expect(urls.map((url) => forgeGalleryIndex(gallery, url))).toEqual([0, 1, 2, 3]);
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
