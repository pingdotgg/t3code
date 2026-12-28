import { describe, expect, it, vi } from "vite-plus/test";
import { openCastSource } from "./videoCast.ts";

function part(start: number, end: number, etag = "v1") {
  return new Response(
    Uint8Array.from({ length: end - start + 1 }, (_, i) => i + start),
    {
      status: 206,
      headers: {
        "content-range": `bytes ${start}-${end}/24`,
        "content-type": "video/mp4",
        etag,
      },
    },
  );
}

describe("opening a video for the receiver", () => {
  it("reads only requested ranges and renews expired links inside the client", async () => {
    const url = vi
      .fn()
      .mockResolvedValueOnce("https://host/video?first")
      .mockResolvedValueOnce("https://host/video?renewed");
    const fetchRange = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(part(0, 0))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(part(12, 14));
    const blob = vi.fn();
    const movie = await openCastSource(
      { fetch: fetchRange },
      { name: "clip.mp4", url, blob },
      new AbortController().signal,
    );
    expect(movie.size).toBe(24);
    expect(movie.mime).toBe("video/mp4");
    const block = await movie.read(12, 3);
    expect(new Uint8Array(await block.arrayBuffer())).toEqual(new Uint8Array([12, 13, 14]));
    expect(blob).not.toHaveBeenCalled();
    expect(
      fetchRange.mock.calls.map(([address, init]) => [
        address,
        new Headers(init?.headers).get("range"),
      ]),
    ).toEqual([
      ["https://host/video?first", "bytes=0-0"],
      ["https://host/video?first", "bytes=12-14"],
      ["https://host/video?renewed", "bytes=12-14"],
    ]);
  });

  it("rejects a changed file or a server returning the wrong bytes", async () => {
    const fetchRange = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(part(0, 0))
      .mockResolvedValueOnce(part(1, 2, "v2"))
      .mockResolvedValueOnce(part(6, 7));
    const movie = await openCastSource(
      { fetch: fetchRange },
      {
        name: "movie.mp4",
        url: async () => "https://host/video",
        blob: vi.fn(),
      },
      new AbortController().signal,
    );
    await expect(movie.read(1, 2)).rejects.toThrow();
    await expect(movie.read(1, 2)).rejects.toThrow();
  });

  it("slices local attachments directly and stops if the player has been closed", async () => {
    const fetchRange = vi.fn();
    const control = new AbortController();
    const source = {
      name: "sample.webm",
      url: async () => "blob:t3code:test",
      blob: async () => new Blob(["video"]),
    };
    const movie = await openCastSource({ fetch: fetchRange }, source, control.signal);
    expect(movie.mime).toBe("video/webm");
    expect(await (await movie.read(1, 2)).text()).toBe("id");
    expect(fetchRange).not.toHaveBeenCalled();
    control.abort();
    await expect(openCastSource({ fetch: fetchRange }, source, control.signal)).rejects.toThrow();
  });
});
