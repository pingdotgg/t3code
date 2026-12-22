import { useState } from "react";
import { act, fakeTimers, render, type Screen } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";
import { AttachmentImage } from "./AttachmentImage";
import { decodeImagePreview } from "../files/decodeImagePreview";

// Hold real browser fetches to https://environment.test/* so Chromium's own DNS/network
// errors never race with the synthetic error events these tests dispatch.
async function pauseEnvironmentRequests(): Promise<AsyncDisposable> {
  const session = cdp();
  await session.send("Fetch.enable", {
    patterns: [{ urlPattern: "https://environment.test/*" }],
  });
  return {
    async [Symbol.asyncDispose]() {
      await session.send("Fetch.disable");
    },
  };
}

vi.mock("../files/decodeImagePreview", () => ({
  decodeImagePreview: vi.fn(),
}));

const revokeUrl = vi.fn();
const bitmap = new Blob(["png"], { type: "image/png" });

function setup() {
  revokeUrl.mockReset();
  vi.mocked(decodeImagePreview).mockReset().mockResolvedValue(bitmap);
}

function image(screen: Screen) {
  const img = screen.container.querySelector("img");
  expect(img).not.toBeNull();
  return img!;
}

// Stands in for the browser failing to decode the current source.
async function failDecode(screen: Screen) {
  const img = image(screen);
  await act(() => {
    img.dispatchEvent(new Event("error"));
  });
  await act(() => vi.dynamicImportSettled());
  return img;
}

it.each([
  { name: "photo.HEIC", mimeType: undefined, heif: true },
  { name: "scan.TIFF", mimeType: undefined, heif: false },
])(
  "converts $name after native decoding fails and releases its preview",
  async ({ name, mimeType, heif }) => {
    setup();
    await using _network = await pauseEnvironmentRequests();
    using _createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:jpeg");
    using _revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeUrl);
    await using screen = await render(
      <AttachmentImage src="https://environment.test/photo" name={name} mimeType={mimeType} />,
    );
    expect(decodeImagePreview).not.toHaveBeenCalled();
    await failDecode(screen);
    expect(image(screen).getAttribute("src")).toBe("blob:jpeg");
    expect(decodeImagePreview).toHaveBeenCalledWith(
      "https://environment.test/photo",
      heif,
      expect.any(AbortSignal),
      false,
    );
    await screen.unmount();
    expect(revokeUrl).toHaveBeenCalledWith("blob:jpeg");
  },
);

it.each([
  ["fresh", "fresh/image.png"],
  ["stale", "stale/image.png?_t3r=1"],
])("retries transient network image errors with a %s signed URL", async (token, expected) => {
  await using _network = await pauseEnvironmentRequests();
  using _timers = fakeTimers();
  const onRefreshSrc = vi
    .fn<() => Promise<string | null>>()
    .mockResolvedValueOnce(`https://environment.test/api/assets/${token}/image.png`);
  await using screen = await render(
    <AttachmentImage
      src="https://environment.test/api/assets/stale/image.png"
      name="image.png"
      mimeType="image/png"
      onRefreshSrc={onRefreshSrc}
    />,
  );

  const img = image(screen);
  expect(img.getAttribute("src")).toBe("https://environment.test/api/assets/stale/image.png");

  await act(() => {
    img.dispatchEvent(new Event("error"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });

  expect(onRefreshSrc).toHaveBeenCalledTimes(1);
  expect(image(screen).getAttribute("src")).toBe(`https://environment.test/api/assets/${expected}`);
});

it("does not retry non-network blob URLs on error", async () => {
  using _timers = fakeTimers();
  const onError = vi.fn();
  const onRefreshSrc = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
  await using screen = await render(
    <AttachmentImage
      src="blob:https://environment.test/revoked"
      name="image.png"
      mimeType="image/png"
      onError={onError}
      onRefreshSrc={onRefreshSrc}
    />,
  );

  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000);
  });

  expect(onRefreshSrc).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalled();
  expect(image(screen).getAttribute("src")).toBe("blob:https://environment.test/revoked");
});

it("caps retries at three attempts even when onRefreshSrc updates the parent src prop", async () => {
  await using _network = await pauseEnvironmentRequests();
  using _timers = fakeTimers();
  const onError = vi.fn();
  let mintCount = 0;

  function StatefulHost() {
    const [src, setSrc] = useState("https://environment.test/api/assets/tok-0/image.png");
    return (
      <AttachmentImage
        src={src}
        name="image.png"
        mimeType="image/png"
        onError={onError}
        onRefreshSrc={async () => {
          mintCount += 1;
          const next = `https://environment.test/api/assets/tok-${mintCount}/image.png`;
          setSrc(next);
          return next;
        }}
      />
    );
  }

  await using screen = await render(<StatefulHost />);

  // Attempt 0 -> 800ms -> tok-1
  await act(() => {
    image(screen).dispatchEvent(new Event("error"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  expect(mintCount).toBe(1);
  expect(image(screen).getAttribute("src")).toBe(
    "https://environment.test/api/assets/tok-1/image.png",
  );

  // Attempt 1 -> 2500ms -> tok-2
  await act(() => {
    image(screen).dispatchEvent(new Event("error"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_600);
  });
  expect(mintCount).toBe(2);
  expect(image(screen).getAttribute("src")).toBe(
    "https://environment.test/api/assets/tok-2/image.png",
  );

  // Attempt 2 -> 5000ms -> tok-3
  await act(() => {
    image(screen).dispatchEvent(new Event("error"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_100);
  });
  expect(mintCount).toBe(3);
  expect(image(screen).getAttribute("src")).toBe(
    "https://environment.test/api/assets/tok-3/image.png",
  );

  // Attempt 3 fails -> retries exhausted, onError fires and no further refresh occurs.
  await act(() => {
    image(screen).dispatchEvent(new Event("error"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  expect(mintCount).toBe(3);
  expect(onError).toHaveBeenCalledTimes(1);
});
