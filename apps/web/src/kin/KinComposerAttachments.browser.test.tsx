import { KIN_BILLS } from "@t3tools/client-runtime/kin/kinBills";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { ExpandedImageDialogHost } from "../components/chat/ExpandedImageDialog";
import { useComposerDraftStore } from "../composerDraftStore";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import {
  KinAttachButton,
  KinComposerAttachmentStrip,
  kinPreviewKey,
  useKinComposerAttachments,
} from "./KinComposerAttachments";
import { kinAttachmentTarget } from "./kinDraft";
import { KinMessageAttachments } from "./KinMessageAttachments";
import { kinLocalPreviews } from "./kinOutbox";

const uploads = vi.hoisted(() => ({
  started: [] as Array<{ readonly id: string; readonly file: File }>,
  released: [] as Array<string>,
}));

vi.mock(import("../lib/attachmentUploadQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
  startAttachmentUpload: ((input: { readonly image: { id: string; file: File } }) => {
    uploads.started.push({ id: input.image.id, file: input.image.file });
  }) as never,
  releaseAttachmentUpload: (id: string) => {
    uploads.released.push(id);
  },
}));
vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useServerConfigs: (() => new Map([["env-1", { environment: { capabilities: {} } }]])) as never,
}));
vi.mock(import("./kinClient"), async (importOriginal) => {
  const real = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...real,
    kinClient: {
      ...real.kinClient,
      send: { ...real.kinClient.send, permissionAtom: () => allowed },
    },
  } as never;
});

const environmentId = EnvironmentId.make("env-1");

function setup(draftKey: string) {
  uploads.started.length = 0;
  uploads.released.length = 0;
  useComposerDraftStore.getState().clearComposerContent(kinAttachmentTarget(draftKey));
}

async function picture(name: string, color: string): Promise<File> {
  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 120;
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("no canvas");
  context.fillStyle = color;
  context.fillRect(0, 0, 160, 120);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (blob === null) throw new Error("no picture");
  return new File([blob], name, { type: "image/png" });
}

function Composer(props: {
  readonly draftKey: string;
  readonly attach: (add: (files: File[]) => Promise<boolean>) => void;
}) {
  const files = useKinComposerAttachments({ environmentId, draftKey: props.draftKey });
  props.attach(files.add);
  return (
    <>
      <KinComposerAttachmentStrip
        environmentId={environmentId}
        draftKey={props.draftKey}
        state={files}
      />
      <ExpandedImageDialogHost threadKey={kinPreviewKey(props.draftKey)} />
    </>
  );
}

describe("a chat opened to add bills", () => {
  it("says to attach with the paperclip, and the line goes once bills are attached", async () => {
    const asked = vi.fn();
    const add = vi.fn((_files: File[]) => Promise.resolve(true));
    await using screen = await render(
      <KinAttachButton
        addComposerAttachments={add}
        focusComposer={() => {}}
        pickOnArrival={{ ask: true, asked, line: KIN_BILLS.attachLine }}
      />,
      { router: false }, // the paperclip has no links
    );
    await expect.element(screen.getByText(KIN_BILLS.attachLine)).toBeVisible();
    expect(asked).toHaveBeenCalledTimes(1);

    const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]');
    if (input === null) throw new Error("no file input");
    await userEvent.upload(input, new File(["%PDF"], "bill.pdf", { type: "application/pdf" }));
    await expect.element(screen.getByText(KIN_BILLS.attachLine)).not.toBeInTheDocument();
    expect(add).toHaveBeenCalledTimes(1);
  });
});

describe("drawing on a picture before it goes", () => {
  it("a draft picture offers Draw, and saving swaps its bytes under the same id", async () => {
    const draftKey = "draw-draft";
    setup(draftKey);
    let add: (files: File[]) => Promise<boolean> = async () => false;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Composer draftKey={draftKey} attach={(next) => (add = next)} />
      </AppAtomRegistryProvider>,
      { router: false }, // the strip and viewer render no links
    );
    expect(await add([await picture("van.png", "#3a7")])).toBe(true);
    const draft = () =>
      useComposerDraftStore.getState().getComposerDraft(kinAttachmentTarget(draftKey));
    const original = draft()?.images[0];
    if (original === undefined) throw new Error("no draft picture");

    // The tile's remove button covers its top right.
    await userEvent.click(screen.getByRole("button", { name: "Preview van.png" }), {
      position: { x: 12, y: 52 },
    });
    await userEvent.click(page.getByRole("button", { name: "Draw on image" }));
    const overlay = page.getByRole("img", { name: "Draw on van.png" });
    await expect.element(overlay).toBeVisible();
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", x: number, y: number) =>
      cdp().send("Input.dispatchMouseEvent", {
        type,
        x: frame.left + x,
        y: frame.top + y,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    const box = overlay.element().getBoundingClientRect();
    await mouse("mousePressed", box.left + 10, box.top + 20);
    await mouse("mouseMoved", box.left + 60, box.top + 40);
    await mouse("mouseReleased", box.left + 60, box.top + 40);
    await vi.waitFor(() =>
      expect(overlay.element().querySelectorAll(":scope > path").length).toBe(1),
    );
    await userEvent.click(page.getByRole("button", { name: "Done" }));
    await expect.element(page.getByRole("button", { name: "Done" })).not.toBeInTheDocument();

    const edited = draft()?.images;
    expect(edited?.map((image) => image.id)).toEqual([original.id]);
    expect(edited?.[0]?.file).not.toBe(original.file);
    expect(uploads.released).toEqual([original.id]);
    expect(uploads.started.at(-1)).toEqual({ id: original.id, file: edited?.[0]?.file });
  });

  it("a sent picture offers no Draw", async () => {
    const clientMessageId = "sent-1";
    const file = await picture("sent.png", "#a37");
    kinLocalPreviews.remember(clientMessageId, [URL.createObjectURL(file)]);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <KinMessageAttachments
          environmentId={environmentId}
          attachments={[
            {
              type: "image",
              id: "a-1",
              name: "sent.png",
              mimeType: "image/png",
              sizeBytes: file.size,
            },
          ]}
          previewKey="kin:sent"
          clientMessageId={clientMessageId}
          unposted
        />
        <ExpandedImageDialogHost threadKey="kin:sent" />
      </AppAtomRegistryProvider>,
      { router: false }, // a message's pictures render no links
    );
    await userEvent.click(screen.getByRole("button", { name: /sent\.png/ }));
    await expect.element(page.getByRole("button", { name: "Close image preview" })).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Draw on image" }))
      .not.toBeInTheDocument();
    kinLocalPreviews.forget(clientMessageId);
  });
});
