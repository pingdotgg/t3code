import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../test/render";
import { resetTrayMark, syncTrayMark } from "./sonderTray";

function setup(platform = "win32") {
  resetTrayMark();
  const setTrayImage = vi.fn((_payload: { image: string | null }) => Promise.resolve());
  const bridge = stubGlobal("desktopBridge", { getClientPlatform: () => platform, setTrayImage });
  return { setTrayImage, [Symbol.dispose]: () => bridge[Symbol.dispose]() };
}

it("sends the tray state only when it changes", () => {
  using app = setup();
  syncTrayMark({ lit: 2, diamond: false });
  syncTrayMark({ lit: 2, diamond: false });
  expect(app.setTrayImage).toHaveBeenCalledTimes(1);
  expect(app.setTrayImage.mock.calls[0]![0].image).toMatch(/^data:image\/png;base64,/);
  syncTrayMark({ lit: 2, diamond: true });
  expect(app.setTrayImage).toHaveBeenCalledTimes(2);
});

it("sends no image when idle so the host restores the app icon", () => {
  using app = setup();
  syncTrayMark({ lit: 1, diamond: false });
  syncTrayMark({ lit: 0, diamond: false });
  expect(app.setTrayImage).toHaveBeenLastCalledWith({ image: null });
});

it("sends the same state again after a failed send or a reset", async () => {
  using app = setup();
  const failed = Promise.reject(new Error("ipc down"));
  app.setTrayImage.mockReturnValueOnce(failed);
  syncTrayMark({ lit: 3, diamond: false });
  await failed.catch(() => undefined);
  syncTrayMark({ lit: 3, diamond: false });
  expect(app.setTrayImage).toHaveBeenCalledTimes(2);
  resetTrayMark();
  syncTrayMark({ lit: 3, diamond: false });
  expect(app.setTrayImage).toHaveBeenCalledTimes(3);
});

it("does nothing off Windows", () => {
  using app = setup("darwin");
  syncTrayMark({ lit: 1, diamond: true });
  expect(app.setTrayImage).not.toHaveBeenCalled();
});
