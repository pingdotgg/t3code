import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { Input } from "./input";
import { Textarea } from "./textarea";

describe("field text direction", () => {
  it("follows the typed text in prose fields, on both input implementations", () => {
    expect(renderToStaticMarkup(<Input />)).toContain('dir="auto"');
    expect(renderToStaticMarkup(<Input nativeInput type="search" />)).toContain('dir="auto"');
    expect(renderToStaticMarkup(<Textarea />)).toContain('dir="auto"');
  });

  it("leaves monospace and typed values alone", () => {
    expect(renderToStaticMarkup(<Input font="mono" />)).not.toContain("dir=");
    expect(renderToStaticMarkup(<Input type="url" />)).not.toContain("dir=");
    expect(renderToStaticMarkup(<Input nativeInput type="password" />)).not.toContain("dir=");
  });

  it("lets a caller keep a path or branch field left to right", () => {
    expect(renderToStaticMarkup(<Input dir="ltr" />)).toContain('dir="ltr"');
    expect(renderToStaticMarkup(<Input nativeInput dir="ltr" />)).toContain('dir="ltr"');
    expect(renderToStaticMarkup(<Textarea dir="ltr" />)).toContain('dir="ltr"');
  });
});
