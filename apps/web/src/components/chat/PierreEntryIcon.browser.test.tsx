import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { PierreEntryIcon } from "./PierreEntryIcon";

it("adds the shared sprite when the first file icon mounts", async () => {
  expect(document.querySelector("symbol")).toBeNull();

  await using screen = await render(
    <PierreEntryIcon pathValue="src/main.ts" kind="file" theme="light" />,
    { router: false },
  );

  const href = screen.container.querySelector("svg[data-pierre-icon] use")?.getAttribute("href");
  expect(href).toMatch(/^#/);
  expect(document.getElementById(href!.slice(1))?.tagName).toBe("symbol");
});
