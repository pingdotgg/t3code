import * as NodeModule from "node:module";
import { describe, expect, it } from "@effect/vitest";

import { installIdentityBrandingTransform } from "./install-identity-branding.ts";

const UPSTREAM = ["T3", "Code"].join(" ");
const UPSTREAM_CONNECT = ["T3", "Connect"].join(" ");

describe("installIdentityBrandingTransform", () => {
  const { transform } = installIdentityBrandingTransform();

  it("leaves modules without upstream names untouched", () => {
    expect(transform('a("The Hub")', "/repo/src/a.ts")).toBeNull();
    expect(transform(`a("${UPSTREAM}")`, "/repo/node_modules/x/a.js")).toBeNull();
    expect(transform(`a("${UPSTREAM}")`, "/repo/src/a.browser.test.ts")).toBeNull();
  });

  // The new names are longer or shorter than upstream's, so the map must follow the shift.
  it("maps code after a renamed name back to where it was", () => {
    const code = `a("${UPSTREAM}"); b("${UPSTREAM_CONNECT}"); target();`;
    const result = transform(code, "/repo/src/a.ts");
    expect(result?.code).toBe(`a("The Hub"); b("The Hub Connect"); target();`);
    const map = new NodeModule.SourceMap(JSON.parse(JSON.stringify(result?.map)));
    const entry = map.findEntry(0, result?.code.indexOf("target") ?? -1);
    expect(entry).toMatchObject({ originalLine: 0, originalColumn: code.indexOf("target") });
  });
});
