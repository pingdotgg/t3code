import { expect, it } from "vite-plus/test";
import { maskBroadcastText } from "./useBroadcastMode";

it("masks pasted and streamed credentials without editing the underlying message", async () => {
  const editor = document.createElement("p");
  editor.contentEditable = "true";
  editor.textContent = "Contact demo@example.org";
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const masked = () =>
    Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
      range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
    );
  expect(masked()).toEqual(["demo@example.org"]);
  const text = document.createTextNode(" at 192.0.2.1");
  editor.append(text);
  await Promise.resolve();
  expect(masked()).toEqual(["demo@example.org", "192.0.2.1"]);
  text.data = " sk-ant-api03-fakeSecret";
  await Promise.resolve();
  expect(masked()).toEqual(["demo@example.org", "sk-ant-api03-fakeSecret"]);
  expect(editor.textContent).toBe("Contact demo@example.org sk-ant-api03-fakeSecret");
  const suffix = document.createElement("strong");
  suffix.textContent = "example.org";
  editor.replaceChildren("demo@", suffix);
  await Promise.resolve();
  expect(masked().join("")).toBe("demo@example.org");
  const preview = document.createElement("div");
  const shadow = preview.attachShadow({ mode: "open" });
  shadow.innerHTML = "<div data-line><span>demo@</span><span>example.org</span></div>";
  editor.replaceWith(preview);
  await Promise.resolve();
  expect(masked().join("")).toBe("demo@example.org");
  const price = document.createElement("span");
  const amount = document.createTextNode("12.50");
  price.append(amount, " USD");
  shadow.replaceChildren(price);
  await Promise.resolve();
  expect(masked().join("")).toBe("12.50 USD");
  amount.data = "8.00";
  await Promise.resolve();
  expect(masked().join("")).toBe("8.00 USD");
  shadow.textContent = "192.0.2.1";
  await Promise.resolve();
  expect(masked()).toEqual(["192.0.2.1"]);
  preview.remove();
  await Promise.resolve();
  expect(masked()).toEqual([]);
});
