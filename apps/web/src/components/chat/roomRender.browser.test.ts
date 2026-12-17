import { expect, it, vi } from "vite-plus/test";
import { createElement } from "react";
import { render } from "../../../test/render";
import { RenderJobs } from "./RenderJobs";
import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  CanvasSource,
  Input,
  Output,
  WebMOutputFormat,
} from "mediabunny";
import { directRoom } from "./directRoom";

async function fixture() {
  const canvas = new OffscreenCanvas(128, 128);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No canvas");
  const source = new CanvasSource(canvas, { codec: "vp9", bitrate: 500000 });
  const target = new BufferTarget();
  const output = new Output({ target, format: new WebMOutputFormat() });
  output.addVideoTrack(source);
  await output.start();
  for (let i = 0; i < 8; i++) {
    ctx.fillStyle = i % 2 ? "red" : "blue";
    ctx.fillRect(0, 0, 128, 128);
    await source.add(i / 8, 1 / 8);
  }
  await output.finalize();
  if (!target.buffer) throw new Error("No fixture");
  return target.buffer;
}

it("renders ranges on the editor only after both approvals and rejects repeated requests", async ({
  onTestFinished,
}) => {
  const disk = await navigator.storage.getDirectory();
  const folder = await disk.getDirectoryHandle("render-placement", { create: true });
  onTestFinished(() => disk.removeEntry(folder.name, { recursive: true }));
  const handle = await folder.getFileHandle("footage.webm", { create: true });
  const writer = await handle.createWritable();
  await writer.write(await fixture());
  await writer.close();
  const file = await handle.getFile();
  const invite = Promise.withResolvers<string>();
  const answer = Promise.withResolvers<string>();
  const ready = Promise.withResolvers<void>();
  const shared = Promise.withResolvers<string>();
  const host = directRoom({
    stun: false,
    receive: vi.fn(),
    folder: vi.fn(),
    status(state, code) {
      if (state === "invite" && code) invite.resolve(code);
      if (state === "connected") ready.resolve();
    },
  });
  onTestFinished(() => host.close());
  const editor = directRoom({
    stun: false,
    invite: await invite.promise,
    receive: vi.fn(),
    folder(root) {
      if (root) shared.resolve(root.id);
    },
    status(state, code) {
      if (state === "answer" && code) answer.resolve(code);
    },
  });
  onTestFinished(() => editor.close());
  await host.accept(await answer.promise);
  await ready.promise;
  host.files.share(folder);
  const list = await editor.files.request(await shared.promise, 0);
  if (list.kind !== "list" || !list.items[0]) throw new Error("No media");
  const options = {
    id: list.items[0].id,
    size: file.size,
    modified: file.lastModified,
    start: 0,
    end: 0.5,
    format: "1:1" as const,
    mute: true,
  };
  const owner = host.files.render;
  const guest = editor.files.render;
  await using ownerPanel = await render(createElement(RenderJobs, { link: host.files }));
  const target = await folder.getFileHandle("output.webm", { create: true });
  const save = vi.fn(async () => target);
  const probe = vi
    .spyOn(VideoEncoder, "isConfigSupported")
    .mockImplementationOnce(async (config) => ({ config, supported: true }))
    .mockImplementationOnce(async (config) => ({ config, supported: false }));
  onTestFinished(() => {
    probe.mockRestore();
  });
  guest.request(file.name, options);
  await expect.poll(() => owner.snapshot().incoming?.phase).toBe("review");
  expect(owner.snapshot().incoming?.delegate).toBe(true);
  probe.mockRestore();
  const clip = owner.snapshot().incoming?.clip;
  if (!clip) throw new Error("No request");
  expect(clip.editorAvailable).toBe(true);
  await guest.approveLocal(save);
  await expect
    .element(ownerPanel.getByRole("checkbox", { name: "Render on the editor’s computer" }))
    .toBeChecked();
  await ownerPanel.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.poll(() => guest.snapshot().outgoing?.delegated).toBe(true);
  expect(save).not.toHaveBeenCalled();
  await Promise.all([guest.approveLocal(save), guest.approveLocal(save)]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(guest.snapshot().outgoing?.phase).toBe("done");
  await expect.poll(() => owner.snapshot().incoming?.phase).toBe("done");
  await expect.element(ownerPanel.getByText("Saved on the editor’s computer")).toBeVisible();
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(await target.getFile()) });
  try {
    expect(await input.computeDuration()).toBeCloseTo(0.5, 1);
    expect((await input.getPrimaryVideoTrack())?.displayWidth).toBe(720);
  } finally {
    input.dispose();
  }
  owner.handle(clip);
  await owner.approve(save);
  expect(save).toHaveBeenCalledTimes(1);
  guest.request(file.name, options);
  await expect.poll(() => owner.snapshot().incoming?.phase).toBe("review");
  expect(owner.snapshot().incoming?.delegate).toBe(false);
  owner.delegate(true);
  await owner.approve(save);
  await expect.poll(() => guest.snapshot().outgoing?.delegated).toBe(true);
  const chosen = Promise.withResolvers<FileSystemFileHandle>();
  const pending = guest.approveLocal(() => chosen.promise);
  owner.decline();
  await expect.poll(() => guest.snapshot().outgoing?.phase).toBe("declined");
  chosen.resolve(handle);
  await pending;
  expect((await handle.getFile()).size).toBe(file.size);
  guest.request(file.name, options);
  await expect.poll(() => owner.snapshot().incoming?.phase).toBe("review");
  await owner.approve(save);
  await expect.poll(() => guest.snapshot().outgoing?.phase).toBe("done");
  expect(save).toHaveBeenCalledTimes(2);
});
