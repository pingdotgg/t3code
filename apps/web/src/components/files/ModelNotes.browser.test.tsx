import {
  formatModelViewHash,
  modelViewFromHref,
  parseModelViewHash,
} from "@t3tools/client-runtime/model-preview/annotations";
import { ModelScene } from "@t3tools/client-runtime/model-preview/scene";
import {
  EnvironmentId,
  ThreadId,
  type AssetResource,
  type PreviewAnnotationPayload,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { Profiler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { cubeStl } from "../../../test/fixtures/modelFiles";
import { render } from "../../../test/render";
import { ComposerModelNotes } from "../chat/ComposerModelNotes";
import { holdComposerSend } from "../chat/preparingComposerImages";
import { ToastProvider } from "~/components/ui/toast";
import { useComposerDraftStore, useComposerThreadDraft } from "~/composerDraftStore";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import { ModelNotesTargetContext, requestModelView } from "./modelNotes";

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

/** Captures wait on these, oldest first, while staging their PNG. */
const stagingGates = vi.hoisted(() => [] as Array<Promise<void>>);
vi.mock(import("~/components/chat/composerAttachmentFiles"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readComposerImageBytes: async (file) => {
      await stagingGates.shift();
      return actual.readComposerImageBytes(file);
    },
  };
});

function gate() {
  let open = () => {};
  stagingGates.push(new Promise<void>((resolve) => (open = resolve)));
  return open;
}

/** The scene the viewer mounted last, so a case can drive its camera. */
function watchScenes() {
  const mount = vi.spyOn(ModelScene, "mount");
  return {
    get current() {
      const scene = mount.mock.results.at(-1)?.value;
      if (!(scene instanceof ModelScene)) throw new Error("no scene mounted");
      return scene;
    },
    get count() {
      return mount.mock.results.length;
    },
    [Symbol.dispose]: () => mount.mockRestore(),
  };
}

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("model-notes"),
  threadId: ThreadId.make("model-notes"),
};
const MODEL_PATH = "assets/cube (rev #2).stl";
const workspaceAt = (modelPath: string) => ({
  path: modelPath,
  resource: (path: string): AssetResource => ({
    _tag: "workspace-file",
    threadId: threadRef.threadId,
    path,
    companion: true,
  }),
});
const workspace = workspaceAt(MODEL_PATH);

function draft() {
  return useComposerDraftStore.getState().getComposerDraft(threadRef);
}
function annotation(): PreviewAnnotationPayload {
  const found = draft()?.previewAnnotations.at(-1);
  if (!found) throw new Error("no annotation in the composer");
  return found;
}

function ComposerRows() {
  const composer = useComposerThreadDraft(threadRef);
  return <ComposerModelNotes target={threadRef} annotations={composer.previewAnnotations} />;
}

function Viewer(props: {
  readonly file: File;
  readonly width?: number;
  readonly attachment?: boolean;
  readonly onCommit?: () => void;
}) {
  return (
    <ModelNotesTargetContext value={{ composerTarget: threadRef, onSend: sent }}>
      <ToastProvider />
      <Profiler id="viewer" onRender={() => props.onCommit?.()}>
        <div
          style={{
            width: props.width ?? 1000,
            height: 640,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <AttachmentFilePreview
            name={props.file.name}
            mimeType={props.file.type}
            sizeBytes={props.file.size}
            file={props.file}
            {...(props.attachment ? {} : { modelWorkspace: workspace })}
          />
        </div>
      </Profiler>
      <ComposerRows />
    </ModelNotesTargetContext>
  );
}
const sent = vi.fn<(annotation: PreviewAnnotationPayload) => void>();

async function decodePng(file: File) {
  const bitmap = await createImageBitmap(file);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext("2d")!;
  context.drawImage(bitmap, 0, 0);
  return context.getImageData(0, 0, bitmap.width, bitmap.height);
}

describe("model notes", () => {
  it("pins numbered notes to the surface and writes them to the composer with a camera link", async () => {
    await page.viewport(1200, 800);
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    using scenes = watchScenes();
    let commits = 0;
    await using screen = await render(<Viewer file={cubeStl()} onCommit={() => commits++} />);
    const viewport = screen.getByRole("application");
    await expect.element(screen.getByRole("button", { name: "Capture view" })).toBeEnabled();

    await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
    await userEvent.click(viewport);
    const field = screen.getByRole("textbox", { name: "Note 1" });
    await expect.element(field).toHaveFocus();
    await userEvent.type(field, "Lift the clamp 3 mm");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("button", { name: "Note 1: Lift the clamp 3 mm" }))
      .toBeVisible();

    // Escape drops a pin that was never written. Pin 1 sits on the centre, so aim beside it.
    await userEvent.click(viewport, { position: { x: 530, y: 330 } });
    await userEvent.type(screen.getByRole("textbox", { name: "Note 2" }), "never mind");
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByRole("textbox", { name: "Note 2" })).not.toBeInTheDocument();

    await vi.waitFor(() => annotation());
    const written = annotation();
    expect(written.comment).toMatch(/^1\. Lift the clamp 3 mm \(at model point [-\d.e, ]+\)$/);
    const link = modelViewFromHref(written.pageUrl);
    expect(link?.path).toBe(MODEL_PATH);
    expect(link?.view).toEqual(parseModelViewHash(formatModelViewHash(scenes.current.cameraView)));
    await vi.waitFor(() =>
      expect(draft()?.images.find((image) => image.id === written.id)?.mimeType).toBe("image/png"),
    );

    // The composer edits the same line the agent will read: Escape drops the edit, Enter saves it.
    const row = screen.getByRole("textbox", { name: "Note 1" });
    await userEvent.clear(row);
    await userEvent.type(row, "Lift the clamp 9 mm");
    expect(annotation().comment).toMatch(/^1\. Lift the clamp 3 mm \(/);
    await userEvent.keyboard("{Escape}");
    await expect.element(row).toHaveValue("Lift the clamp 3 mm");
    expect(annotation().comment).toMatch(/^1\. Lift the clamp 3 mm \(/);
    await userEvent.clear(row);
    await userEvent.type(row, "Lift the clamp 4 mm");
    await userEvent.keyboard("{Enter}");
    expect(annotation().comment).toMatch(/^1\. Lift the clamp 4 mm \(/);

    // Orbiting moves the pin on the page without a React render.
    const pin = screen.getByRole("button", { name: /^Note 1:/ }).element() as HTMLElement;
    const before = pin.style.transform;
    const committed = commits;
    viewport.element().focus();
    await userEvent.keyboard("{ArrowLeft}");
    await vi.waitFor(() => expect(pin.style.transform).not.toBe(before));
    expect(commits).toBe(committed);

    await userEvent.click(screen.getByRole("button", { name: "Send to chat" }));
    await vi.waitFor(() =>
      expect(sent).toHaveBeenCalledWith(expect.objectContaining({ id: written.id })),
    );

    // Deleting the pin takes its line out of the composer.
    await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
    await userEvent.click(screen.getByRole("button", { name: /^Note 1:/ }));
    await userEvent.click(screen.getByRole("button", { name: "Delete note 1" }));
    expect(annotation().comment).toBe("");
  });

  it("captures a transparent view without the floor grid, even with no pins", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    using scenes = watchScenes();
    await page.viewport(1200, 800);
    await using screen = await render(<Viewer file={cubeStl(20, "capture.stl")} />);
    const capture = screen.getByRole("button", { name: "Capture view" });
    await expect.element(capture).toBeEnabled();

    let previous: File | undefined;
    const png = async () => {
      await userEvent.click(capture);
      let file: File | undefined;
      await vi.waitFor(() => {
        file = draft()?.images.find((image) => image.id === annotation().id)?.file;
        expect(file).toBeDefined();
        expect(file).not.toBe(previous);
      });
      previous = file;
      return decodePng(file!);
    };
    expect(scenes.current.gridVisible).toBe(true);
    const withGrid = await png();
    expect(annotation().comment).toBe("");
    expect(scenes.current.gridVisible).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Floor grid" }));
    const withoutGrid = await png();
    expect(withGrid.data).toEqual(withoutGrid.data);
    // Empty space stays transparent, so the theme behind a sent capture shows through.
    const alpha = (x: number, y: number) => withGrid.data[(y * withGrid.width + x) * 4 + 3];
    const { width, height } = withGrid;
    expect([
      alpha(0, 0),
      alpha(width - 1, 0),
      alpha(0, height - 1),
      alpha(width - 1, height - 1),
    ]).toEqual([0, 0, 0, 0]);
    expect(alpha(Math.floor(width / 2), Math.floor(height / 2))).toBe(255);
  });

  it("opens a saved view exactly and keeps pins stale but readable when the file changes", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    using scenes = watchScenes();
    await page.viewport(1200, 800);
    await using screen = await render(<Viewer file={cubeStl(20, "revised.stl")} />);
    const viewport = screen.getByRole("application");
    await expect.element(screen.getByRole("button", { name: "Capture view" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
    await userEvent.click(viewport);
    await userEvent.type(screen.getByRole("textbox", { name: "Note 1" }), "Chamfer the edge");
    await userEvent.keyboard("{Enter}");

    const saved = { position: [31.25, 12.5, -40.125], target: [1, -2, 0.5] } as const;
    requestModelView(null, MODEL_PATH, saved);
    await vi.waitFor(() => expect(scenes.current.cameraView).toEqual(saved));

    const first = scenes.current;
    const mounted = scenes.count;
    await screen.rerender(<Viewer file={cubeStl(30, "revised.stl")} />);
    await vi.waitFor(() => expect(scenes.count).toBe(mounted + 1));
    // The replacement takes over the camera the user had, not a fresh framing.
    expect(scenes.current).not.toBe(first);
    expect(scenes.current.cameraView).toEqual(saved);

    await expect
      .element(screen.getByRole("button", { name: "Stale note 1: Chamfer the edge" }))
      .toBeInTheDocument();
    expect(annotation().comment).toMatch(/^1\. Chamfer the edge \(stale: /);
    await expect.element(screen.getByText("Stale")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Remove note 1" }));
    expect(annotation().comment).toBe("");
  });

  it("sends the newest capture with its own camera, holding the send until it is staged", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    using scenes = watchScenes();
    await page.viewport(1200, 800);
    await using screen = await render(<Viewer file={cubeStl(20, "order.stl")} />);
    const capture = screen.getByRole("button", { name: "Capture view" });
    await expect.element(capture).toBeEnabled();
    const imageFile = () => draft()?.images.find((image) => image.id === annotation().id)?.file;

    const openFirst = gate();
    await userEvent.click(capture);
    const firstView = scenes.current.cameraView;
    scenes.current.orbit(0.6, 0.2);
    const secondView = scenes.current.cameraView;
    const openSecond = gate();
    await userEvent.click(capture);
    await expect.element(screen.getByRole("button", { name: "Send to chat" })).toBeDisabled();
    // A composer send made now waits for the capture rather than going without it.
    const held = holdComposerSend(threadRef);
    expect(held).not.toBeNull();

    // The newer capture lands first; the older one must not replace it when it lands later.
    openSecond();
    await expect(held).resolves.toEqual({ status: "ready" });
    await vi.waitFor(() => expect(imageFile()).toBeDefined());
    const staged = imageFile();
    expect(modelViewFromHref(annotation().pageUrl)?.view).toEqual(secondView);
    expect(secondView).not.toEqual(firstView);
    openFirst();
    await expect.element(screen.getByRole("button", { name: "Send to chat" })).toBeEnabled();
    expect(imageFile()).toBe(staged);
    expect(modelViewFromHref(annotation().pageUrl)?.view).toEqual(secondView);
  });

  it("keeps the pins of two attachments with the same name apart", async () => {
    await page.viewport(1200, 800);
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    await using screen = await render(<Viewer file={cubeStl(20, "part.stl")} attachment />);
    await expect.element(screen.getByRole("button", { name: "Capture view" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
    await userEvent.click(screen.getByRole("application"));
    await userEvent.type(screen.getByRole("textbox", { name: "Note 1" }), "First part");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(annotation().screenshot).not.toBeNull());
    const first = annotation();

    await screen.rerender(<Viewer file={cubeStl(30, "part.stl")} attachment />);
    await expect.element(screen.getByRole("button", { name: "Capture view" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /^(Stale note|Note) 1:/ }).query()).toBeNull();
    expect(annotation()).toEqual(first);
    expect(annotation().comment).not.toMatch(/stale/);
  });
});
