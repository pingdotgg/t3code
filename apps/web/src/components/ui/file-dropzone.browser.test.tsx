import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { FileDropzone } from "./file-dropzone";

const labels = {
  prompt: "Drop files or click",
  dropping: "Release to add",
  hint: "Images up to 10 bytes",
};

function input(container: HTMLElement): HTMLInputElement {
  const element = container.querySelector<HTMLInputElement>('[data-slot="file-dropzone-input"]');
  if (!element) throw new Error("input missing");
  return element;
}

describe("FileDropzone", () => {
  it("accepts matching files and rejects wrong types and oversized files", async () => {
    const onFiles = vi.fn();
    await using screen = await render(
      <FileDropzone
        labels={labels}
        accept="image/*,.txt"
        maxSizeBytes={10}
        multiple
        onFiles={onFiles}
      />,
    );
    const ok = new File(["tiny"], "ok.png", { type: "image/png" });
    const text = new File(["abc"], "note.txt", { type: "" });
    const wrongType = new File(["x"], "data.pdf", { type: "application/pdf" });
    const tooBig = new File(["x".repeat(50)], "big.png", { type: "image/png" });
    await userEvent.upload(input(screen.container), [ok, text, wrongType, tooBig]);
    expect(onFiles).toHaveBeenCalledTimes(1);
    const [accepted, rejected] = onFiles.mock.calls[0] as [
      File[],
      { file: File; reason: string }[],
    ];
    expect(accepted.map((file) => file.name)).toEqual(["ok.png", "note.txt"]);
    expect(rejected.map(({ file, reason }) => [file.name, reason])).toEqual([
      ["data.pdf", "type"],
      ["big.png", "size"],
    ]);
  });

  it("highlights while dragging over and handles a drop", async () => {
    const onFiles = vi.fn();
    await using screen = await render(<FileDropzone labels={labels} onFiles={onFiles} />);
    const zone = screen.getByRole("button", { name: /Drop files/ });
    const element = zone.element();
    const transfer = new DataTransfer();
    transfer.items.add(new File(["a"], "a.txt", { type: "text/plain" }));
    element.dispatchEvent(
      new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
    await expect.element(screen.getByText("Release to add")).toBeVisible();
    element.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
    expect(onFiles).toHaveBeenCalledTimes(1);
    const [dropped] = onFiles.mock.calls[0] as [File[]];
    expect(dropped.map((file) => file.name)).toEqual(["a.txt"]);
    await expect.element(screen.getByText("Drop files or click")).toBeVisible();
  });

  it("ignores a drop while disabled", async () => {
    const onFiles = vi.fn();
    await using screen = await render(<FileDropzone labels={labels} disabled onFiles={onFiles} />);
    const transfer = new DataTransfer();
    transfer.items.add(new File(["a"], "a.txt"));
    screen
      .getByRole("button")
      .element()
      .dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
      );
    expect(onFiles).not.toHaveBeenCalled();
  });
});
