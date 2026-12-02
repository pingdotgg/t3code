import { GTProvider, getTranslationsSnapshot, msg, part, plural, useGT } from "gt-react";
import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { m } from "./messages";

function QuotaLabel({
  remaining,
  timeLeft,
}: {
  readonly remaining: number;
  readonly timeLeft: number;
}) {
  const gt = useGT();
  return <span>{gt`${{ remaining }}% left · ${{ timeLeft }}% of the window left`}</span>;
}

it("formats Turkish quota and time separately and switches back to English", async () => {
  await getTranslationsSnapshot("tr");

  await using screen = await render(
    <GTProvider locale="tr">
      <QuotaLabel remaining={25} timeLeft={70} />
    </GTProvider>,
  );
  await expect.element(screen.getByText("Kalan kota %25 · Kalan süre %70")).toBeVisible();
  expect(m(null)).toBeNull();
  expect(m(undefined)).toBeUndefined();

  await screen.rerender(
    <GTProvider locale="en">
      <QuotaLabel remaining={25} timeLeft={70} />
    </GTProvider>,
  );
  await expect.element(screen.getByText("25% left · 70% of the window left")).toBeVisible();
});

it("formats the English source when the Turkish catalog lacks the message", async () => {
  await getTranslationsSnapshot("tr");
  await using _screen = await render(
    <GTProvider locale="tr">
      <span />
    </GTProvider>,
  );
  const fallback = (count: number) =>
    msg`${plural({ count }, { one: "1 unlisted item", other: part`${{ count }} unlisted items` })}`;
  expect(m(fallback(1))).toBe("1 unlisted item");
  expect(m(fallback(2))).toBe("2 unlisted items");
});
