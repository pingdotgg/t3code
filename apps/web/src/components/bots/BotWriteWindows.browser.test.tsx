import { BotId } from "@t3tools/contracts/baseSchemas";
import { type BotWriteGrant } from "@t3tools/contracts/bots";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { BotWriteGrantsList } from "./BotWriteWindows";

const grant = (patch: Partial<BotWriteGrant>): BotWriteGrant => ({
  id: "ww_1",
  botId: BotId.make("bot-1"),
  personId: "p-bryant",
  displayName: "Bryant",
  choice: "1h",
  grantedAt: "2026-12-15T12:00:00.000Z",
  expiresAt: "2026-12-15T13:00:00.000Z",
  ...patch,
});

describe("BotWriteGrantsList", () => {
  it("lists open windows with their time left, hides run-out ones, and ends one now", async () => {
    vi.setSystemTime(Date.parse("2026-12-15T12:15:00.000Z"));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ended: Array<string> = [];
    await using _ = await render(
      <BotWriteGrantsList
        grants={[
          grant({}),
          grant({ id: "ww_2", displayName: "Casey", expiresAt: "2026-12-15T12:10:00.000Z" }),
        ]}
        canEnd
        failure={null}
        onEnd={(grantId) => ended.push(grantId)}
      />,
    );
    const row = page.getByRole("listitem");
    await expect.element(row).toBeVisible();
    // Casey's window ran out five minutes ago.
    expect(row.all()).toHaveLength(1);
    expect(row.element().textContent).toBe("Bryant · Allow for 1 hour45 min leftEnd now");

    await userEvent.click(page.getByRole("button", { name: "End now" }));
    expect(ended).toEqual(["ww_1"]);
  });

  it("says when no operator has a window open", async () => {
    await using _ = await render(
      <BotWriteGrantsList grants={[]} canEnd failure={null} onEnd={() => {}} />,
    );
    await expect
      .element(page.getByText("No operator's writes are running without asking right now."))
      .toBeVisible();
  });
});
