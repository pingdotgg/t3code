import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { VoiceLevelLine } from "./VoiceLevelLine";

it("draws a new level when notified, without a render", async () => {
  const history = new Float32Array(64);
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  await using screen = await render(
    <VoiceLevelLine subscribe={subscribe} history={history} className="h-8 w-16 text-black" />,
  );
  const canvas = screen.container.querySelector("canvas")!;
  const inked = () => {
    const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
    let alpha = 0;
    for (let index = 3; index < data.length; index += 4) alpha += data[index]!;
    return alpha;
  };
  const silent = inked();
  expect(silent).toBeGreaterThan(0);

  history.fill(1);
  for (const listener of listeners) listener();
  expect(inked()).toBeGreaterThan(silent);

  await screen.unmount();
  expect(listeners.size).toBe(0);
});
