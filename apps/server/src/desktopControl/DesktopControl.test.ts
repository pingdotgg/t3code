import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type { DesktopCommand } from "./Commands.ts";
import * as DesktopControl from "./DesktopControl.ts";

const info: DesktopControl.HelperInfo = {
  displays: [
    { x: 0, y: 0, width: 1728, height: 1117, main: true },
    { x: -3440, y: -407, width: 3440, height: 1440, main: false },
  ],
  front: { pid: 7, name: "TextEdit" },
  pointer: { x: -1720, y: 313 },
  accessibility: true,
};

const setup = (options: {
  readonly enabled?: boolean;
  readonly act?: DesktopControl.HelperActOutput;
}) => {
  const sent: Array<ReadonlyArray<DesktopCommand>> = [];
  const helper = DesktopControl.MacHelper.of({
    info: Effect.succeed(info),
    capture: () => Effect.succeed("cG5n"),
    act: (steps) =>
      Effect.sync(() => {
        sent.push(steps);
        return (
          options.act ?? { accessibility: true, results: steps.map(() => ({ status: "done" })) }
        );
      }),
  });
  const layer = Layer.effect(DesktopControl.DesktopControl, DesktopControl.make()).pipe(
    Layer.provide(Layer.succeed(DesktopControl.MacHelper, helper)),
    Layer.provide(
      ServerSettingsService.layerTest({ enableDesktopControl: options.enabled ?? true }),
    ),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-desktop-control-test-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
  return { sent, layer };
};

describe("DesktopControl", () => {
  it.effect("maps screenshot pixels to the display's global points and reports every line", () => {
    const { sent, layer } = setup({
      act: {
        accessibility: true,
        results: [{ status: "done" }, { status: "refused", detail: "on-truhub-window" }],
      },
    });
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      const observed = yield* desktop.observe({ display: 1 });
      // 3440 points wide is scaled to 1568 pixels.
      expect(observed.screenshot).toMatchObject({ width: 1568, height: 656 });
      expect(observed.pointer).toEqual({ x: 784, y: 328 });
      expect(observed.displays.map((d) => [d.width, d.height])).toEqual([
        [1568, 1014],
        [1568, 656],
      ]);

      const result = yield* desktop.act({
        display: 1,
        commands: 'click 0 0\nclick 10 10\ntype "x"',
      });
      const click = sent[0]![0]!;
      expect(click.kind === "click" && click.at.x).toBeCloseTo(-3440 + 0.5 / (1568 / 3440));
      expect(result.results.map((r) => r.status)).toEqual(["done", "refused", "skipped"]);
      expect(result.results[1]!.detail).toContain("TruHub window");
    }).pipe(Effect.provide(layer));
  });

  it.effect("runs nothing when a line does not parse, and says which", () => {
    const { sent, layer } = setup({});
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      const error = yield* Effect.flip(desktop.act({ commands: "click 1 1\nclick 99999 1" }));
      expect(error).toMatchObject({ _tag: "DesktopCommandError", line: 2 });
      expect(sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses while turned off in Settings, or off macOS", () => {
    const off = setup({ enabled: false });
    const linux = setup({});
    return Effect.gen(function* () {
      const turnedOff = yield* Effect.flip(
        DesktopControl.DesktopControl.pipe(
          Effect.flatMap((desktop) => desktop.observe({})),
          Effect.provide(off.layer),
        ),
      );
      expect(turnedOff.message).toContain("turned off in TruHub Settings");
      const notMac = yield* Effect.flip(
        DesktopControl.DesktopControl.pipe(
          Effect.flatMap((desktop) => desktop.act({ commands: "click 1 1" })),
          Effect.provide(linux.layer),
          Effect.provideService(HostProcess.Platform, "linux"),
        ),
      );
      expect(notMac.message).toContain("only when the TruHub server runs on macOS");
      expect(linux.sent).toEqual([]);
    });
  });
});
