import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { CommandOutputPanel } from "./CommandOutputPanel";

it("keeps earlier lines selected while styled output grows", async () => {
  const output = (text: string) =>
    Atom.make(
      AsyncResult.success<CommandOutputView, never>({
        output: { ...EMPTY_TERMINAL_OUTPUT, text },
        running: true,
      }),
    );
  const panel = (text: string) => {
    const atom = output(text);
    return (
      <CommandOutputPanel
        environmentId={EnvironmentId.make("env")}
        threadId={ThreadId.make("thread")}
        itemId={TurnItemId.make("item")}
        source={() => atom}
      />
    );
  };
  const first = "\u001b[31mfailed\u001b[0m one\n";
  await using screen = await render(panel(first));
  const line = screen.container.querySelector<HTMLElement>("span[style]")!;
  getSelection()!.selectAllChildren(line);

  await screen.rerender(panel(`${first}plain \u001b[32mpassed\u001b[0m two\n`));

  expect(screen.container.textContent).toContain("failed one\nplain passed two\n");
  expect(screen.container.querySelector("span[style]")).toBe(line);
  expect(getSelection()!.toString()).toBe("failed");
});
