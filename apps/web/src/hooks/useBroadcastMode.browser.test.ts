import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { expect, it, vi } from "vite-plus/test";
import { maskBroadcastText } from "./useBroadcastMode";

it("masks pasted and streamed credentials without editing the underlying message", async () => {
  const editor = document.createElement("p");
  editor.contentEditable = "true";
  editor.textContent = "Contact demo@example.org";
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const field = document.createElement("input");
  document.body.append(field);
  using _field = { [Symbol.dispose]: () => field.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const expectFieldMasked = (masked: boolean) =>
    vi.waitFor(() => expect(field.hasAttribute("data-broadcast-mask")).toBe(masked));
  field.setAttribute("value", "192.0.2.1");
  await expectFieldMasked(true);
  field.removeAttribute("value");
  await expectFieldMasked(false);
  field.value = "demo@example.org";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(true);
  field.value = "public";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await expectFieldMasked(false);
  const expectMasked = (...expected: string[]) =>
    vi.waitFor(() => {
      const masked = Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
        range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
      );
      expect(masked).toEqual(expected);
    });
  await expectMasked("demo@example.org");
  const text = document.createTextNode(" at 192.0.2.1");
  editor.append(text);
  await expectMasked("demo@example.org", "192.0.2.1");
  text.data = " sk-ant-api03-fakeSecret";
  await expectMasked("demo@example.org", "sk-ant-api03-fakeSecret");
  await vi.waitFor(() =>
    expect(editor.textContent).toBe("Contact demo@example.org sk-ant-api03-fakeSecret"),
  );
  const suffix = document.createElement("strong");
  suffix.textContent = "example.org";
  editor.replaceChildren("demo@", suffix);
  await expectMasked("demo@", "example.org");
  const preview = document.createElement("div");
  const shadow = preview.attachShadow({ mode: "open" });
  shadow.innerHTML = "<div data-line><span>file@</span><span>example.org</span></div>";
  editor.replaceWith(preview);
  await expectMasked("file@", "example.org");
  const price = document.createElement("span");
  const amount = document.createTextNode("12.50");
  price.append(amount, " USD");
  shadow.replaceChildren(price);
  await expectMasked("12.50", " USD");
  amount.data = "8.00";
  await expectMasked("8.00", " USD");
  shadow.textContent = "192.0.2.1";
  await expectMasked("192.0.2.1");
  preview.remove();
  await expectMasked();
});

it("keeps broadcast highlight attributes on the ProseMirror host inside Tiptap editors", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  using _container = { [Symbol.dispose]: () => container.remove() };
  const editor = new Editor({
    element: container,
    extensions: [StarterKit],
    content: "<p>Contact demo@example.org</p><p>Server 192.0.2.1</p>",
  });
  using _editor = { [Symbol.dispose]: () => editor.destroy() };

  const host = editor.view.dom;
  let totalMutations = 0;
  let innerHighlightMutations = 0;
  const observer = new MutationObserver((records) => {
    totalMutations += records.length;
    for (const record of records) {
      if (
        record.type === "attributes" &&
        record.attributeName === "data-broadcast-highlight" &&
        record.target !== host
      ) {
        innerHighlightMutations += 1;
      }
    }
  });
  observer.observe(host, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  using _observer = { [Symbol.dispose]: () => observer.disconnect() };

  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };

  const expectMasked = (...expected: string[]) =>
    vi.waitFor(() => {
      const masked = Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
        range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
      );
      expect(masked).toEqual(expected);
    });
  const expectHostOnlyHighlight = (present: boolean) => {
    expect(host.hasAttribute("data-broadcast-highlight")).toBe(present);
    for (const paragraph of host.querySelectorAll("p")) {
      expect(paragraph.hasAttribute("data-broadcast-highlight")).toBe(false);
    }
  };

  await expectMasked("demo@example.org", "192.0.2.1");
  expectHostOnlyHighlight(true);

  editor.commands.setContent("<p>Public line</p><p>Server 192.0.2.1</p>");
  await expectMasked("192.0.2.1");
  expectHostOnlyHighlight(true);

  editor.commands.setContent("<p>Public line</p><p>Another safe line</p>");
  await expectMasked();
  await vi.waitFor(() => expectHostOnlyHighlight(false));

  expect(innerHighlightMutations).toBe(0);
  expect(totalMutations).toBeLessThan(50);
});
