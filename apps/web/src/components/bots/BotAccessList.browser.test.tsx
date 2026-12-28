import { DEFAULT_BOT_ACCESS } from "@t3tools/contracts/bots";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { BotAccessList } from "./BotAccessList";
import { EMPTY_BOT_DRAFT, type BotDraft } from "./botEditor.logic";

const saved: Array<BotDraft["access"]> = [];

function Harness() {
  const [draft, setDraft] = useState<BotDraft>({ ...EMPTY_BOT_DRAFT, kind: "team" });
  return (
    <BotAccessList
      candidates={[
        { id: "p-bryant", displayName: "Bryant" },
        { id: "p-pat", displayName: "Pat" },
      ]}
      candidatesFailed={false}
      draft={draft}
      canOperate
      set={(patch) =>
        setDraft((current) => {
          const next = { ...current, ...patch };
          saved.push(next.access);
          return next;
        })
      }
    />
  );
}

describe("BotAccessList", () => {
  it("lists people, makes one an operator, and caps their write windows at 4 hours until changed", async () => {
    await using _ = await render(<Harness />);
    await expect
      .element(page.getByText("Only you can use the shell.", { exact: false }))
      .toBeVisible();
    const longest = page.getByRole("combobox", { name: "Longest write window" });
    await expect.element(longest).toHaveTextContent("4 hours");

    await page.getByRole("button", { name: "Only people I list" }).click();
    await expect.element(page.getByText("Nobody else is listed yet.")).toBeVisible();
    await page.getByRole("combobox", { name: "Add a person" }).click();
    await page.getByRole("option", { name: "Bryant" }).click();
    await page.getByRole("button", { name: "Operator" }).click();
    await longest.click();
    await page.getByRole("option", { name: "1 hour" }).click();

    expect(saved.at(-1)).toEqual({
      ...DEFAULT_BOT_ACCESS,
      mode: "listed",
      people: [{ personId: "p-bryant", displayName: "Bryant", level: "operator" }],
      maxWriteWindow: "1h",
    });
    await page.getByRole("button", { name: "Remove Bryant" }).click();
    expect(saved.at(-1)?.people).toEqual([]);
  });
});
