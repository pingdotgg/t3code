import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { type Config, showsLivePreview } from "../src/config.ts";

const config = (extra: Partial<Config> = {}): Config => ({
  port: 4791,
  whisperCli: "whisper-cli",
  whisperCwd: ".",
  whisperArgs: [],
  model: "model.bin",
  ffmpeg: "ffmpeg",
  t3Command: "t3",
  ...extra,
});

/** Unit: the live preview runs only where whisper.cpp runs, unless the config turns it off. */
NodeTest.test("showsLivePreview follows the local engine and livePreview", () => {
  NodeAssert.equal(showsLivePreview(config(), true), true);
  NodeAssert.equal(showsLivePreview(config({ livePreview: true }), true), true);
  NodeAssert.equal(showsLivePreview(config({ livePreview: false }), true), false);
  NodeAssert.equal(showsLivePreview(config(), false), false);
});
