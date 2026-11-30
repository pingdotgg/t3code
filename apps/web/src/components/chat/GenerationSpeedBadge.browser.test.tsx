import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadDetails } from "~/state/threads";
import { GenerationSpeedBadge } from "./GenerationSpeedBadge";

vi.mock("~/state/threads", () => ({
  environmentThreadDetails: { generationSpeedAtom: vi.fn() },
}));

it("announces the latest speed periodically instead of reading every visual change", async () => {
  const speed = Atom.make<number | null>(null);
  vi.mocked(environmentThreadDetails.generationSpeedAtom).mockReturnValue(speed);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <GenerationSpeedBadge
        thread={{ environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") }}
        runId={RunId.make("run")}
        size="tv"
      />
    </AppAtomRegistryProvider>,
    { router: false },
  );
  const announcement = screen.container.querySelector('[aria-live="polite"]');
  expect(announcement?.textContent).toBe("");
  using _timers = fakeTimers();

  await act(() => appAtomRegistry.set(speed, 12.3));
  expect(announcement?.textContent).toBe("Estimated output tokens per second: 12.3");
  await act(() => appAtomRegistry.set(speed, 23.4));
  expect(screen.container.textContent).toContain("≈23.4 tok/s");
  expect(announcement?.textContent).toBe("Estimated output tokens per second: 12.3");
  await act(() => vi.advanceTimersByTime(10_000));
  expect(announcement?.textContent).toBe("Estimated output tokens per second: 23.4");

  await act(() => appAtomRegistry.set(speed, null));
  expect(announcement?.textContent).toBe("");
  expect(screen.container.querySelector('[aria-live="polite"]')).toBe(announcement);
});
