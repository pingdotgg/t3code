import "~/index.css";
import { expect, it, vi } from "vite-plus/test";

let formattingLocale: string | undefined = "en";
vi.mock(import("~/i18n/I18nProvider"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, useFormattingLocale: () => formattingLocale };
});

import { render } from "../../../test/render";
import { AgentElapsed } from "./AgentElapsed";

const startedAt = "2026-01-01T00:00:00.000Z";

async function elapsedText(minutes: number, locale: string) {
  formattingLocale = locale;
  const completedAt = new Date(Date.parse(startedAt) + minutes * 60_000).toISOString();
  await using screen = await render(
    <div data-testid="elapsed" style={{ padding: 8, font: "16px sans-serif" }}>
      <AgentElapsed agent={{ status: "completed", startedAt, completedAt }} compact />
    </div>,
  );
  return screen.getByTestId("elapsed").element().textContent;
}

it("shows one decimal of hours in the English format", async () => {
  expect(await elapsedText(90, "en")).toBe("1.5h");
});

it("shows one decimal of hours with the formatting locale's decimal separator", async () => {
  expect(await elapsedText(90, "de")).toBe("1,5h");
});

it("leaves minutes and whole hours unchanged", async () => {
  expect(await elapsedText(59, "de")).toBe("59m");
  expect(await elapsedText(600, "de")).toBe("10h");
});
