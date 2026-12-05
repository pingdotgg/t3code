import { describe, expect, it } from "vite-plus/test";
import { m } from "../i18n/messages";
import { resolveMobileStageLabel } from "./mobileBranding";

const label = (appVariant: unknown) => {
  const message = resolveMobileStageLabel(appVariant);
  return message === null ? null : m(message);
};

describe("resolveMobileStageLabel", () => {
  it("badges only internal builds", () => {
    expect(label("production")).toBeNull();
    expect(label(undefined)).toBeNull();
    expect(label("development")).toBe("Dev");
    expect(label("preview")).toBe("Nightly");
  });
});
