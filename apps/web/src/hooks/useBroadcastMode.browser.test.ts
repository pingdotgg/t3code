import { expect, it, vi } from "vite-plus/test";
import { maskBroadcastText } from "./useBroadcastMode";

it("keeps composer chip labels separate from the prompt when masking prices", async () => {
  const editor = document.createElement("div");
  editor.className = "composer-tiptap";
  editor.contentEditable = "true";
  editor.innerHTML = '<p><span contenteditable="false"><button>1:07</button></span> </p>';
  document.body.append(editor);
  using _editor = { [Symbol.dispose]: () => editor.remove() };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const paragraph = editor.querySelector("p")!;
  const label = editor.querySelector("button")!;
  const prompt = paragraph.lastChild as Text;
  const masked = () =>
    Array.from(CSS.highlights.get("broadcast")!, (range) =>
      range.startContainer.textContent?.slice(range.startOffset, range.endOffset),
    );

  prompt.appendData("$");
  await Promise.resolve();
  expect(masked()).toEqual([]);
  paragraph.prepend("$");
  prompt.data = "25";
  await Promise.resolve();
  expect(masked()).toEqual([]);

  label.textContent = "demo@example.org";
  prompt.data = " $25";
  await Promise.resolve();
  expect(masked().sort()).toEqual(["$25", "demo@example.org"]);
});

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
  const authKey = `AQ.${"aB3dEF5gH7jK9mN1pQ2rS4tU6vW8xY0zA".repeat(2).slice(0, 50)}`;
  text.data = ` ${authKey.slice(0, 20)} AQ.abc`;
  await expectMasked("demo@example.org", authKey.slice(0, 20));
  text.data = ` ${authKey} AQ.abc FAQ.markdown faq.wordpress.com`;
  await expectMasked("demo@example.org", authKey);
  text.data = ` key%3D${authKey}`;
  await expectMasked("demo@example.org", authKey);
  text.data = " aq.password=example1234";
  await expectMasked("demo@example.org", "password=example1234", "aq.password");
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
