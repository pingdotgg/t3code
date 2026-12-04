import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { ScrollToEndButton } from "../../components/chat/TimelineOverlays";
import { ChatWorkingIndicator } from "./ChatWorkingIndicator";
import { scrollToEndBottom, WORKING_INDICATOR_RESERVE_PX } from "./chatWorkingIndicator.logic";

const environmentId = EnvironmentId.make("working-indicator-layout");
const COMPOSER_INSET = 120;
const LONG_SUMMARY =
  "3 new messages from the agent about the deploy, the lint job and the flaky end-to-end suite";

const intersects = (a: DOMRect, b: DOMRect) =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

it.each([
  [361, 662],
  [1280, 800],
])(
  "keeps ChatWorkingIndicator clear of ScrollToEndButton, aligned with the composer, and click-through at %ix%i",
  async (width, height) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(width, height);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await using screen = await render(
      <div className="relative h-dvh w-full">
        <button type="button" data-under className="absolute inset-0" />
        <ScrollToEndButton
          bottom={scrollToEndBottom(COMPOSER_INSET, COMPOSER_INSET, WORKING_INDICATOR_RESERVE_PX)}
          summary={LONG_SUMMARY}
          onScrollToEnd={() => undefined}
        />
        <ChatWorkingIndicator
          chatMode
          environmentId={environmentId}
          working
          localSendPending={false}
          activityRun={null}
          runtime={null}
          startedAt="2026-11-21T00:00:00.000Z"
          composerInset={COMPOSER_INSET}
        />
        <div className="chat-composer-lane absolute inset-x-0 bottom-0">
          <div
            data-composer-stack
            className="mx-auto w-full max-w-(--chat-content-max-width)"
            style={{ height: COMPOSER_INSET }}
          />
        </div>
      </div>,
    );
    const query = (selector: string) => screen.container.querySelector(selector)!;
    const layer = query("[data-chat-working-indicator]");
    await expect.element(page.getByText(/^Working for /)).toBeVisible();
    const pillEl = layer.firstElementChild!.firstElementChild!;
    const pill = pillEl.getBoundingClientRect();
    const timerSpan = pillEl.querySelector("span")!;
    const labelTextNode = timerSpan.previousSibling;
    expect(labelTextNode?.nodeType).toBe(Node.TEXT_NODE);
    const labelRange = document.createRange();
    const trimmedLabel = (labelTextNode!.textContent ?? "").trimEnd();
    labelRange.setStart(labelTextNode!, 0);
    labelRange.setEnd(labelTextNode!, trimmedLabel.length);
    expect(
      timerSpan.getBoundingClientRect().left - labelRange.getBoundingClientRect().right,
    ).toBeGreaterThan(1);

    expect(
      intersects(
        layer.getBoundingClientRect(),
        query("[data-scroll-to-end]").getBoundingClientRect(),
      ),
    ).toBe(false);
    expect(getComputedStyle(layer).pointerEvents).toBe("none");
    const hit = document.elementFromPoint(pill.left + pill.width / 2, pill.top + pill.height / 2);
    expect(hit).toBe(query("[data-under]"));
    expect(pill.left).toBe(query("[data-composer-stack]").getBoundingClientRect().left);
  },
);

it("localizes Working… and Working for text in non-English locales (#523)", async () => {
  await using screen = await render(
    <div className="relative h-dvh w-full">
      <ChatWorkingIndicator
        chatMode
        environmentId={environmentId}
        working
        localSendPending={false}
        activityRun={null}
        runtime={null}
        startedAt={null}
        composerInset={COMPOSER_INSET}
      />
    </div>,
    { locale: "zh" },
  );

  await expect.element(page.getByText("处理中…", { exact: true })).toBeVisible();

  await screen.rerender(
    <div className="relative h-dvh w-full">
      <ChatWorkingIndicator
        chatMode
        environmentId={environmentId}
        working
        localSendPending={false}
        activityRun={null}
        runtime={null}
        startedAt="2026-11-21T00:00:00.000Z"
        composerInset={COMPOSER_INSET}
      />
    </div>,
  );

  await expect.element(page.getByText(/^已工作 /)).toBeVisible();
});
