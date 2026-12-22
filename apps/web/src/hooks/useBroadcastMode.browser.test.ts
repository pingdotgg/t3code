import { expect, it, vi } from "vite-plus/test";
import { getStandardThemeColors } from "@t3tools/shared/themeColors";
import { getThemeModes } from "@t3tools/shared/themeFile";
import { BUILT_IN_THEMES, type ThemeColors } from "@t3tools/shared/themePalettes";
import { applyThemeColorPreview, applyThemePalette } from "~/themePalette";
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

it("stripes the gray mask only on themes with a surface the gray would vanish into", () => {
  const message = document.createElement("p");
  message.textContent = "Contact demo@example.org";
  document.body.append(message);
  using _message = { [Symbol.dispose]: () => message.remove() };
  using _theme = { [Symbol.dispose]: () => applyThemePalette("light") };
  const stop = maskBroadcastText(document);
  using _mask = { [Symbol.dispose]: () => stop?.() };
  const mask = () => {
    const style = getComputedStyle(message, "::highlight(broadcast)");
    return { gray: style.backgroundColor, stripe: style.textDecorationColor };
  };
  const preview = (colors: Partial<ThemeColors>) => {
    applyThemeColorPreview({ ...getStandardThemeColors("light"), ...colors }, "light", undefined);
    return mask();
  };
  const unstriped = { gray: "rgb(128, 128, 128)", stripe: "rgba(0, 0, 0, 0)" };

  for (const appearance of ["light", "dark"] as const) {
    applyThemePalette(appearance, appearance);
    expect(mask(), appearance).toEqual(unstriped);
  }
  for (const theme of BUILT_IN_THEMES) {
    for (const appearance of getThemeModes(theme)) {
      applyThemePalette(theme.id, appearance);
      expect(mask(), `${theme.id} ${appearance}`).toEqual(unstriped);
    }
  }

  // The gray stays, so the mask still shows on blends of these surfaces that no role names.
  expect(preview({ surface: "#868686" })).toEqual({ ...unstriped, stripe: "rgb(0, 0, 0)" });
  applyThemeColorPreview(
    { ...getStandardThemeColors("dark"), surface: "#6a6a6a" },
    "dark",
    undefined,
  );
  expect(mask()).toEqual({ ...unstriped, stripe: "rgb(255, 255, 255)" });
  // A translucent row paints #797979 on this sidebar, and near white on the canvas.
  expect(preview({ sidebar: "#202020", sidebarRowActive: "#ffffff66" })).toEqual({
    ...unstriped,
    stripe: "rgb(0, 0, 0)",
  });
  // An annotation's HTML preview paints muted at 60% on the popover: #818181 here.
  expect(preview({ canvas: "#202020", surfaceOverlay: "#202020", muted: "#c1c1c1" })).toEqual({
    ...unstriped,
    stripe: "rgb(0, 0, 0)",
  });
  // A proposed plan paints the card at 70% on the canvas: #888888 here.
  expect(preview({ canvas: "#ffffff", surface: "#555555" })).toEqual({
    ...unstriped,
    stripe: "rgb(0, 0, 0)",
  });
  expect(preview({})).toEqual(unstriped);
});
