import { expect, it } from "vite-plus/test";

import { LAUNCH_WINDOW_MS, launchBotStep } from "./fork-launch-bot";

const moment = { homeVisible: true, homeShown: true, threadOpen: false, sinceLaunchMs: 0 };

it("opens over a visible Home inside the window", () => {
  expect(launchBotStep(moment)).toBe("open");
});

it("waits for a Home that has not been shown yet", () => {
  expect(launchBotStep({ ...moment, homeVisible: false, homeShown: false })).toBe("wait");
});

it("stays closed once the user has left a shown Home", () => {
  expect(launchBotStep({ ...moment, homeVisible: false })).toBe("skip");
});

it("leaves an open Thread or an elapsed window alone", () => {
  expect(launchBotStep({ ...moment, threadOpen: true })).toBe("skip");
  expect(launchBotStep({ ...moment, sinceLaunchMs: LAUNCH_WINDOW_MS + 1 })).toBe("skip");
  expect(launchBotStep({ ...moment, homeVisible: false, homeShown: false, threadOpen: true })).toBe(
    "skip",
  );
});
