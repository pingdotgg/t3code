import {
  formatModelViewHash,
  modelViewFromHref,
  parseModelViewHash,
} from "@t3tools/client-runtime/model-preview/annotations";
import { ModelScene } from "@t3tools/client-runtime/model-preview/scene";
import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  ThreadId,
  type AssetResource,
  type PreviewAnnotationPayload,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { ApertureIcon, BoxIcon } from "lucide-react";
import { Profiler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { cubeStl } from "../../../test/fixtures/modelFiles";
import { render } from "../../../test/render";
import { ComposerModelNotes } from "../chat/ComposerModelNotes";
import { holdComposerSend } from "../chat/preparingComposerImages";
import { ToastProvider } from "~/components/ui/toast";
import { Toggle } from "~/components/ui/toggle";
import { useComposerDraftStore, useComposerThreadDraft } from "~/composerDraftStore";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import ModelViewer from "./ModelViewer";
import {
  modelNotesKey,
  ModelNotesTargetContext,
  newModelNotesEntry,
  requestModelView,
  writeModelNotes,
} from "./modelNotes";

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

  it("keeps a phone dock with a .blend's mode switch inside the pane", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    const file = cubeStl(20, "switch.stl");
    await using screen = await render(
      <ModelNotesTargetContext value={{ composerTarget: threadRef, onSend: sent }}>
        <div style={{ width: 390, height: 640, display: "flex", flexDirection: "column" }}>
          <ModelViewer
            src={URL.createObjectURL(file)}
            attachmentKey="switch"
            name={file.name}
            format="stl"
            environmentId={null}
            workspace={null}
            onSummary={() => undefined}
            onRetry={() => undefined}
            dockLead={() => (
              <div className="flex items-center gap-0.5 p-0.5">
                <Toggle size="dock" pressed aria-label="Viewport">
                  <BoxIcon />
                </Toggle>
                <Toggle size="dock" aria-label="Camera Render">
                  <ApertureIcon />
                </Toggle>
              </div>
            )}
          />
        </div>
      </ModelNotesTargetContext>,
    );
    const dock = screen.getByRole("toolbar", { name: "3D view controls" });
    await expect.element(dock).toBeVisible();
    // Beside the switch, Capture view is its camera icon alone, as in the picked phone board.
    await expect
      .element(screen.getByRole("button", { name: "Capture view" }))
      .toHaveTextContent("");
    const box = dock.element().getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(390);
    expect(dock.element().scrollWidth).toBeLessThanOrEqual(dock.element().clientWidth);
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

  it("keeps every dock control inside the dock beside an open file tree and on phones", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    await page.viewport(1200, 800);
    for (const width of [280, 390, 1000]) {
      await using screen = await render(
        <Viewer file={cubeStl(20, `dock-${width}.stl`)} width={width} />,
      );
      const capture = screen.getByRole("button", { name: "Capture view" });
      await expect.element(capture).toBeEnabled();
      const dock = screen.getByRole("toolbar", { name: "3D view controls" }).element();
      const bounds = dock.getBoundingClientRect();
      expect(bounds.right).toBeLessThanOrEqual(width);
      for (const control of dock.querySelectorAll("button")) {
        const rect = control.getBoundingClientRect();
        expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
        expect(rect.right).toBeLessThanOrEqual(bounds.right);
      }
      // Below 420 px the right pill drops Capture view's label so both pills stay on one row.
      expect(capture.element().textContent).toBe(width < 420 ? "" : "Capture view");
    }
  });

  it("keeps Annotate, Capture view, and Send to chat stationary across view and pin state changes", async () => {
    await page.viewport(1200, 800);
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    await using screen = await render(<Viewer file={cubeStl(20, "stable.stl")} width={540} />);
    const annotate = screen.getByRole("button", { name: "Annotate" });
    const capture = screen.getByRole("button", { name: "Capture view" });
    const send = screen.getByRole("button", { name: "Send to chat" });
    await expect.element(capture).toBeEnabled();
    await expect.element(send).toBeDisabled();

    const dock = screen.getByRole("toolbar", { name: "3D view controls" }).element();
    const snapshot = () => {
      const origin = dock.getBoundingClientRect().left;
      return {
        annotate: annotate.element().getBoundingClientRect().left - origin,
        capture: capture.element().getBoundingClientRect().left - origin,
        send: send.element().getBoundingClientRect().left - origin,
      };
    };
    const initial = snapshot();

    await userEvent.click(screen.getByRole("button", { name: "Shading: Shaded" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Wireframe" }));
    expect(snapshot()).toEqual(initial);

    await userEvent.click(screen.getByRole("button", { name: "Camera preset: Iso" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Front" }));
    expect(snapshot()).toEqual(initial);

    await userEvent.click(capture);
    await expect.element(send).toBeEnabled();
    expect(snapshot()).toEqual(initial);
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

  it("keeps the note editor inside the pane next to its right edge", async () => {
    for (const width of [390, 1000]) {
      await page.viewport(1200, 800);
      useComposerDraftStore.getState().clearComposerContent(threadRef);
      await using screen = await render(
        <Viewer file={cubeStl(20, `edge-${width}.stl`)} width={width} />,
      );
      await expect.element(screen.getByRole("button", { name: "Capture view" })).toBeEnabled();
      const viewport = screen.getByRole("application");
      // Zoomed in until the model reaches past the pane, then aimed at its rightmost surface.
      (viewport.element() as HTMLElement).focus();
      for (let step = 0; step < 3; step++) await userEvent.keyboard("+");
      await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
      const field = screen.getByRole("textbox", { name: "Note 1" });
      let hit = width;
      for (let x = width - 12; x > width / 2 && !field.query(); x -= 12) {
        hit = x;
        await userEvent.click(viewport, { position: { x, y: 320 } });
      }
      await expect.element(field).toHaveFocus();
      // Placed to the pin's right, the 240 px editor would run past the pane here.
      expect(hit + 16 + 240).toBeGreaterThan(width);
      const pane = viewport.element().getBoundingClientRect();
      const editor = field.element().parentElement!.getBoundingClientRect();
      expect(editor.left).toBeGreaterThanOrEqual(pane.left);
      expect(editor.right).toBeLessThanOrEqual(pane.right);
      await userEvent.keyboard("{Escape}");
    }
  });

  it("reaches Delete from the note field with Tab", async () => {
    await page.viewport(1200, 800);
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    await using screen = await render(<Viewer file={cubeStl(20, "tab.stl")} />);
    await expect.element(screen.getByRole("button", { name: "Capture view" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
    await userEvent.click(screen.getByRole("application"));
    await userEvent.type(screen.getByRole("textbox", { name: "Note 1" }), "Drill here");
    await userEvent.keyboard("{Enter}");

    await userEvent.click(screen.getByRole("button", { name: "Note 1: Drill here" }));
    // The viewer's editor comes before the composer's row of the same name.
    await expect.element(screen.getByRole("textbox", { name: "Note 1" }).first()).toHaveFocus();
    await userEvent.keyboard("{Tab}");
    await expect.element(screen.getByRole("button", { name: "Delete note 1" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("button", { name: "Note 1: Drill here" }))
      .not.toBeInTheDocument();
    expect(annotation().comment).toBe("");
  });

  it("keeps the last capture and camera when the model is out of frame, and offers to fit", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    using scenes = watchScenes();
    await page.viewport(1200, 800);
    await using screen = await render(<Viewer file={cubeStl(20, "frame.stl")} />);
    const capture = screen.getByRole("button", { name: "Capture view" });
    await expect.element(capture).toBeEnabled();
    await userEvent.click(capture);
    const imageFile = () => draft()?.images.find((image) => image.id === annotation().id)?.file;
    await vi.waitFor(() => expect(imageFile()).toBeDefined());
    const staged = { file: imageFile(), pageUrl: annotation().pageUrl };

    scenes.current.setView({ position: [0, 0, 500], target: [0, 0, 1000] });
    await userEvent.click(capture);
    await expect.element(page.getByText("The model is out of view")).toBeVisible();
    expect(imageFile()).toBe(staged.file);
    expect(annotation().pageUrl).toBe(staged.pageUrl);

    await userEvent.click(page.getByRole("button", { name: "Fit and capture" }));
    await vi.waitFor(() => expect(imageFile()).not.toBe(staged.file));
    expect(annotation().pageUrl).not.toBe(staged.pageUrl);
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

  it("says why a capture could not be attached when the draft is full", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().addImages(
      threadRef,
      Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => {
        const file = new File([`image ${index}`], `filler-${index}.png`, { type: "image/png" });
        return {
          type: "image" as const,
          id: `filler-${index}`,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          previewUrl: `blob:filler-${index}`,
          file,
        };
      }),
    );
    await page.viewport(1200, 800);
    await using screen = await render(<Viewer file={cubeStl(20, "full.stl")} />);
    const capture = screen.getByRole("button", { name: "Capture view" });
    await expect.element(capture).toBeEnabled();
    const open = gate();
    await userEvent.click(capture);
    // A send made while the capture prepares waits for it, and is dropped when it is refused.
    const held = holdComposerSend(threadRef);
    expect(held).not.toBeNull();
    open();
    await expect(held).resolves.toEqual({ status: "cancelled" });
    await expect.element(page.getByText("Could not attach the 3D capture")).toBeVisible();
    // No notes without their picture: the refused capture leaves nothing in the draft.
    expect(draft()?.previewAnnotations ?? []).toEqual([]);
    expect(draft()?.images).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    await expect.element(screen.getByRole("button", { name: "Send to chat" })).toBeDisabled();
  });

  it("keeps a pin edited during a refused first capture out of the composer", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().addImages(
      threadRef,
      Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }, (_, index) => {
        const file = new File([`image ${index}`], `filler-${index}.png`, { type: "image/png" });
        return {
          type: "image" as const,
          id: `filler-${index}`,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          previewUrl: `blob:filler-${index}`,
          file,
        };
      }),
    );
    await page.viewport(1200, 800);
    await using screen = await render(<Viewer file={cubeStl(20, "edit-first.stl")} />);
    await expect.element(screen.getByRole("button", { name: "Capture view" })).toBeEnabled();
    const open = gate();
    await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
    await userEvent.click(screen.getByRole("application"));
    await userEvent.type(screen.getByRole("textbox", { name: "Note 1" }), "Drill here");
    await userEvent.keyboard("{Enter}");

    // Edited while its first PNG is still being staged.
    await userEvent.click(screen.getByRole("button", { name: "Note 1: Drill here" }));
    await userEvent.fill(screen.getByRole("textbox", { name: "Note 1" }).first(), "Drill deeper");
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("button", { name: "Note 1: Drill deeper" }))
      .toBeInTheDocument();
    expect(draft()?.previewAnnotations ?? []).toEqual([]);

    open();
    await expect.element(page.getByText("Could not attach the 3D capture")).toBeVisible();
    expect(draft()?.previewAnnotations ?? []).toEqual([]);
    await expect
      .element(screen.getByRole("button", { name: "Note 1: Drill deeper" }))
      .not.toBeInTheDocument();
  });

  it("hands a dock send to the send handler, which holds it for another model's capture", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    sent.mockReset();
    const model = (label: string, file: File) => (
      <section aria-label={label} style={{ width: 600, height: 400, display: "flex" }}>
        <AttachmentFilePreview
          name={file.name}
          mimeType={file.type}
          sizeBytes={file.size}
          file={file}
          modelWorkspace={workspaceAt(`assets/${file.name}`)}
        />
      </section>
    );
    await page.viewport(1200, 800);
    await using screen = await render(
      <ModelNotesTargetContext value={{ composerTarget: threadRef, onSend: sent }}>
        {model("Bracket", cubeStl(20, "bracket.stl"))}
        {model("Clamp", cubeStl(30, "clamp.stl"))}
      </ModelNotesTargetContext>,
    );
    const bracket = screen.getByRole("region", { name: "Bracket" });
    const clamp = screen.getByRole("region", { name: "Clamp" });
    await expect.element(bracket.getByRole("button", { name: "Capture view" })).toBeEnabled();
    await expect.element(clamp.getByRole("button", { name: "Capture view" })).toBeEnabled();

    await userEvent.click(bracket.getByRole("button", { name: "Capture view" }));
    const send = bracket.getByRole("button", { name: "Send to chat" });
    await expect.element(send).toBeEnabled();
    const bracketId = annotation().id;

    const openClamp = gate();
    await userEvent.click(clamp.getByRole("button", { name: "Capture view" }));
    await userEvent.click(send);
    // The click reaches the send handler at once, with the thread it was made in; the handler
    // holds the whole draft until the clamp's picture is staged.
    expect(sent).toHaveBeenCalledWith(expect.objectContaining({ id: bracketId }));
    const held = holdComposerSend(threadRef);
    expect(held).not.toBeNull();

    openClamp();
    await expect(held).resolves.toEqual({ status: "ready" });
    const clampAnnotation = draft()?.previewAnnotations.find((entry) => entry.id !== bracketId);
    expect(clampAnnotation?.screenshot).not.toBeNull();
    expect(draft()?.images.some((image) => image.id === clampAnnotation?.id)).toBe(true);
  });

  it("keeps a note picked before the model changed as stale, out of the capture", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    using scenes = watchScenes();
    using capture = vi.spyOn(ModelScene.prototype, "capture");
    await page.viewport(1200, 800);
    await using screen = await render(<Viewer file={cubeStl(20, "swap.stl")} />);
    await expect.element(screen.getByRole("button", { name: "Capture view" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
    await userEvent.click(screen.getByRole("application"));
    const field = screen.getByRole("textbox", { name: "Note 1" });
    await userEvent.type(field, "Round this corner");

    // Another editor saves the model while the note is still being written.
    const mounted = scenes.count;
    await screen.rerender(<Viewer file={cubeStl(30, "swap.stl")} />);
    await vi.waitFor(() => expect(scenes.count).toBe(mounted + 1));
    (field.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");

    await expect
      .element(screen.getByRole("button", { name: "Stale note 1: Round this corner" }))
      .toBeInTheDocument();
    await vi.waitFor(() =>
      expect(annotation().comment).toMatch(/^1\. Round this corner \(stale: /),
    );
    expect(capture.mock.calls.at(-1)?.[0]).toEqual([]);
  });

  it("refuses a note that would push the notes past one message, keeping what was typed", async () => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    using scenes = watchScenes();
    await page.viewport(1200, 800);
    await using screen = await render(<Viewer file={cubeStl(20, "budget.stl")} />);
    await expect.element(screen.getByRole("button", { name: "Capture view" })).toBeEnabled();
    const key = modelNotesKey(threadRef, { path: MODEL_PATH, attachmentKey: "budget.stl" });
    const entry = newModelNotesEntry({
      name: "budget.stl",
      path: MODEL_PATH,
      revision: "seeded",
      view: scenes.current.cameraView,
    });
    // Far off the model, so a click on the centre places a new pin.
    const seeded = Array.from({ length: 13 }, (_, index) => ({
      id: `seed-${index}`,
      number: index + 1,
      text: "x".repeat(500),
      point: [1000, 1000, 1000] as const,
      normal: [0, 1, 0] as const,
      stale: false,
    }));
    const image = scenes.current.capture([], "#346bf1");
    if (!image) throw new Error("the model is out of view");
    await writeModelNotes(
      threadRef,
      key,
      { ...entry, notes: seeded, nextNumber: 14 },
      { image, view: scenes.current.cameraView },
    );
    const rows = () => annotation().comment.split("\n").length;
    expect(rows()).toBe(13);

    await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
    await userEvent.click(screen.getByRole("application"));
    const field = screen.getByRole("textbox", { name: "Note 14" });
    await userEvent.fill(field, "y".repeat(500));
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("These notes are too long to send")).toBeVisible();
    await expect.element(field).toHaveValue("y".repeat(500));
    expect(rows()).toBe(13);

    await userEvent.fill(field, "Drill a pilot hole");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(rows()).toBe(14));

    // The composer's row is held to the same limit.
    const row = screen.getByRole("textbox", { name: "Note 14" });
    await userEvent.fill(row, "z".repeat(500));
    await userEvent.keyboard("{Enter}");
    await expect.element(row).toHaveValue("z".repeat(500));
    expect(annotation().comment).toMatch(/\n14\. Drill a pilot hole \(/);
  });
});
