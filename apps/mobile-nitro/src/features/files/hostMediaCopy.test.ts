import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { createHostMediaCopies } from "./hostMediaCopy.ts";

const source = {
  environmentId: EnvironmentId.make("environment"),
  resource: {
    _tag: "media-file" as const,
    threadId: ThreadId.make("thread"),
    path: "/repo/clip.mp4",
  },
};

it("downloads a host file once for Save, Share and Save while its revision is unchanged", async () => {
  const sizes = new Map<string, number>();
  const downloads: Array<string> = [];
  let authorizations = 0;
  let fileRevision: string | null = "rev-1";
  const copy = createHostMediaCopies({
    authorize: async () => {
      authorizations += 1;
      return fileRevision === null
        ? null
        : { url: `https://host.test/signed-${authorizations}`, fileRevision };
    },
    download: async (url) => {
      downloads.push(url);
      const uri = `file:///cache/${downloads.length}/clip.mp4`;
      sizes.set(uri, 1_000);
      return uri;
    },
    fileSize: (uri) => sizes.get(uri) ?? -1,
    now: () => 0,
  });

  const saved = await copy(source, "clip.mp4", 0);
  expect(await copy(source, "clip.mp4", 50_000)).toBe(saved);
  expect(await copy(source, "clip.mp4", 0)).toBe(saved);
  expect(authorizations).toBe(3);
  expect(downloads).toEqual(["https://host.test/signed-1"]);

  // A copy saved earlier answers a size-limited Share without another transfer.
  expect(await copy(source, "clip.mp4", 999)).toBe("too-large");
  expect(downloads).toHaveLength(1);

  // A file regenerated at the same path, or a copy the OS reclaimed, downloads again.
  fileRevision = "rev-2";
  await copy(source, "clip.mp4", 0);
  expect(downloads).toHaveLength(2);
  sizes.clear();
  await copy(source, "clip.mp4", 0);
  expect(downloads).toHaveLength(3);

  fileRevision = null;
  expect(await copy(source, "clip.mp4", 0)).toBe("unauthorized");
  expect(downloads).toHaveLength(3);
});
