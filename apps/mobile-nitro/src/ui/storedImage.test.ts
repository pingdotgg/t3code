import { expect, it } from "vite-plus/test";

import { confirmStoredImage, type StoredImage } from "./storedImage.ts";

const stored = (input: Partial<StoredImage>): StoredImage => ({
  url: "file:///cache/images/0/a",
  key: "chart.png@1",
  mutable: true,
  isGone: async () => false,
  ...input,
});

it("uses a host file's stored copy only for the revision a new mint reports", async () => {
  expect(await confirmStoredImage(stored({}), async () => "chart.png@1")).toBe(
    "file:///cache/images/0/a",
  );
  // Overwritten on the host since the thread drew it: the viewer loads the URL, as Save does.
  expect(await confirmStoredImage(stored({}), async () => "chart.png@2")).toBeNull();
  // No answer in time, or none at all.
  expect(await confirmStoredImage(stored({}), async () => undefined)).toBeNull();
  expect(
    await confirmStoredImage(stored({}), () => Promise.reject(new Error("offline"))),
  ).toBeNull();
  expect(
    await confirmStoredImage(stored({ isGone: async () => true }), async () => "chart.png@1"),
  ).toBeNull();
});

it("asks for no mint for content that cannot change", async () => {
  const freshKey = () => Promise.reject(new Error("not asked"));
  const attachment = stored({ mutable: false, key: "attachment" });
  expect(await confirmStoredImage(attachment, freshKey)).toBe("file:///cache/images/0/a");
  expect(
    await confirmStoredImage({ ...attachment, isGone: async () => true }, freshKey),
  ).toBeNull();
});
