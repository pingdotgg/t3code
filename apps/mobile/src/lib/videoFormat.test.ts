import { describe, expect, it } from "vite-plus/test";

import { isMatroskaVideo } from "./videoFormat";

function respond(contentType: string, bytes: ReadonlyArray<number>) {
  return async () =>
    new Response(new Uint8Array(bytes), { headers: { "content-type": contentType } });
}

const signal = new AbortController().signal;
const attachment = "https://github.com/user-attachments/assets/0f1e2d3c";

describe("isMatroskaVideo", () => {
  it("decides from a file name's extension without fetching", async () => {
    const unreachable = async () => {
      throw new Error("fetched");
    };
    expect(await isMatroskaVideo({ uri: "x", name: "before.webm" }, unreachable, signal)).toBe(
      true,
    );
    expect(await isMatroskaVideo({ uri: "x", name: "before.mp4" }, unreachable, signal)).toBe(
      false,
    );
  });

  it("reads the type of an attachment whose name has no extension", async () => {
    const webm = respond("video/webm", []);
    expect(await isMatroskaVideo({ uri: attachment, name: "demo" }, webm, signal)).toBe(true);
  });

  it("recognises WebM by its first bytes when the type is generic", async () => {
    const webm = respond("application/octet-stream", [0x1a, 0x45, 0xdf, 0xa3, 0x01]);
    const mp4 = respond("application/octet-stream", [0x00, 0x00, 0x00, 0x20, 0x66]);
    expect(await isMatroskaVideo({ uri: attachment, name: "demo" }, webm, signal)).toBe(true);
    expect(await isMatroskaVideo({ uri: attachment, name: "demo" }, mp4, signal)).toBe(false);
  });

  it("treats a failed probe as a playable format", async () => {
    const failing = async () => {
      throw new Error("offline");
    };
    expect(await isMatroskaVideo({ uri: attachment, name: "demo" }, failing, signal)).toBe(false);
  });
});
