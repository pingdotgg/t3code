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
  const onDisk = new Set<string>();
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
    download: async (url, fileName) => {
      downloads.push(url);
      const directory = `host-media/${downloads.length}`;
      onDisk.add(directory);
      const path = `${directory}/${fileName}`;
      return { directory, path, uri: `file:///cache/${path}`, bytes: 1_000 };
    },
    exists: async (directory) => onDisk.has(directory),
    remove: (directory) => onDisk.delete(directory),
  });

  const saved = await copy(source, "clip.mp4");
  expect(await copy(source, "clip.mp4")).toBe(saved);
  expect(await copy(source, "clip.mp4")).toBe(saved);
  expect(authorizations).toBe(3);
  expect(downloads).toEqual(["https://host.test/signed-1"]);

  // A file regenerated at the same path, or a copy the OS reclaimed, downloads again.
  fileRevision = "rev-2";
  await copy(source, "clip.mp4");
  expect(downloads).toHaveLength(2);
  onDisk.clear();
  await copy(source, "clip.mp4");
  expect(downloads).toHaveLength(3);

  fileRevision = null;
  expect(await copy(source, "clip.mp4")).toBe("unavailable");
  expect(downloads).toHaveLength(3);
});
