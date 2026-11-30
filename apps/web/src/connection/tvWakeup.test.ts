import { expect, it, vi } from "vite-plus/test";
import { subscribeTvWakeups } from "./tvWakeup";

it("wakes the live TV route on ArkWeb resume or network recovery and unsubscribes", () => {
  const target = new EventTarget();
  const wake = vi.fn();
  let path = "/tv/environment/thread";
  const unsubscribe = subscribeTvWakeups(target, () => path, wake);

  target.dispatchEvent(new CustomEvent("y3-tv-resume"));
  expect(wake).toHaveBeenCalledTimes(1);
  target.dispatchEvent(new Event("online"));
  expect(wake).toHaveBeenCalledTimes(2);

  path = "/tv-other";
  target.dispatchEvent(new CustomEvent("y3-tv-resume"));
  expect(wake).toHaveBeenCalledTimes(2);

  path = "/tv";
  unsubscribe();
  target.dispatchEvent(new CustomEvent("y3-tv-resume"));
  target.dispatchEvent(new Event("online"));
  expect(wake).toHaveBeenCalledTimes(2);
});
