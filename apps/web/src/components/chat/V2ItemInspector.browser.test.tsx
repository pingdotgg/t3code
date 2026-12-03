import "~/index.css";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import {
  EnvironmentId,
  type OrchestrationV2GetTurnItemResult,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import { EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import { V2ItemInspector } from "./V2ItemInspector";

const environmentId = EnvironmentId.make("environment-local");
const fixture = makeStreamingTimelineFixture();
const commandItem = fixture.visibleTurnItems[1]!;
const toolItem = fixture.visibleTurnItems[4]!;
const omittedToolItem = {
  ...toolItem,
  item: { ...toolItem.item, outputOmitted: true },
} as OrchestrationV2ProjectedTurnItem;

function inspector(
  projectedItem: OrchestrationV2ProjectedTurnItem,
  atoms: {
    readonly detail?: Atom.Atom<AsyncResult.AsyncResult<OrchestrationV2GetTurnItemResult, unknown>>;
    readonly output?: Atom.Atom<AsyncResult.AsyncResult<CommandOutputView, unknown>>;
  },
) {
  const detail = atoms.detail ?? Atom.make(AsyncResult.initial<never, never>());
  const output = atoms.output;
  return (
    <V2ItemInspector
      projectedItem={projectedItem}
      environmentId={environmentId}
      source={{
        detail: () => detail,
        ...(output ? { commandOutput: () => output } : {}),
      }}
    />
  );
}

function loadingStatus(container: HTMLElement) {
  return container.querySelector<HTMLElement>('[role="status"][aria-label="Loading output…"]');
}

function expectReservedLines(status: HTMLElement) {
  const lineHeight = Number.parseFloat(getComputedStyle(status).lineHeight);
  expect(status.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3);
  expect(status.getBoundingClientRect().height).toBeCloseTo(lineHeight * 3, 0);
  expect(status.textContent).toBe("");
}

const commandOutput = (text: string, running = false) =>
  AsyncResult.success<CommandOutputView>({ output: { ...EMPTY_TERMINAL_OUTPUT, text }, running });
const failed = (message: string) =>
  AsyncResult.failure<never, unknown>(Cause.fail(new Error(message)));

describe("V2ItemInspector output loading", () => {
  it("reserves output lines while command output loads, then streams and follows it", async () => {
    await using screen = await render(
      inspector(commandItem, { output: Atom.make(AsyncResult.initial(true)) }),
    );
    const status = loadingStatus(screen.container);
    expect(status).not.toBeNull();
    expectReservedLines(status!);

    const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n");
    await screen.rerender(
      inspector(commandItem, { output: Atom.make(commandOutput(lines, true)) }),
    );
    expect(loadingStatus(screen.container)).toBeNull();
    expect(screen.container.textContent).toContain("line 59");
    const scroller = screen.container.querySelector<HTMLElement>(".max-h-80")!;
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);
    expect(scroller.scrollTop + scroller.clientHeight).toBeCloseTo(scroller.scrollHeight, 0);

    await screen.rerender(
      inspector(commandItem, { output: Atom.make(commandOutput(`${lines}\nline 60`)) }),
    );
    expect(scroller.scrollTop + scroller.clientHeight).toBeCloseTo(scroller.scrollHeight, 0);
  });

  it("shows no-output and error states for a command instead of the placeholder", async () => {
    await using screen = await render(
      inspector(commandItem, { output: Atom.make(commandOutput("")) }),
    );
    expect(loadingStatus(screen.container)).toBeNull();
    expect(screen.container.textContent).toContain("No output.");

    await screen.rerender(
      inspector(commandItem, {
        output: Atom.make(failed("Stream closed")),
      }),
    );
    expect(loadingStatus(screen.container)).toBeNull();
    expect(screen.container.textContent).toContain("Couldn't load output: Stream closed");
  });

  it("reserves output lines while fetched tool output loads, then shows it", async () => {
    await using screen = await render(
      inspector(omittedToolItem, { detail: Atom.make(AsyncResult.initial(true)) }),
    );
    const status = loadingStatus(screen.container);
    expect(status).not.toBeNull();
    expectReservedLines(status!);

    await screen.rerender(
      inspector(omittedToolItem, {
        detail: Atom.make(
          AsyncResult.success<OrchestrationV2GetTurnItemResult>({
            item: { ...toolItem.item, output: "FETCHED_TOOL_OUTPUT" },
          } as OrchestrationV2GetTurnItemResult),
        ),
      }),
    );
    expect(loadingStatus(screen.container)).toBeNull();
    expect(screen.container.textContent).toContain("FETCHED_TOOL_OUTPUT");
  });

  it("shows the fetch error for tool output instead of the placeholder", async () => {
    await using screen = await render(
      inspector(omittedToolItem, {
        detail: Atom.make(failed("Detail unavailable")),
      }),
    );
    expect(loadingStatus(screen.container)).toBeNull();
    expect(screen.container.textContent).toContain("Couldn't load output: Detail unavailable");
  });
});
