import * as NodeAssert from "node:assert/strict";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { estimatedFraction, ProgressTracker } from "../src/progress.ts";

NodeTest.test("the estimate rises with time and never reaches done", () => {
  NodeAssert.equal(estimatedFraction(0, 10_000), 0);
  NodeAssert.equal(estimatedFraction(5_000, 10_000), 0.45);
  NodeAssert.equal(estimatedFraction(10_000, 10_000), 0.9);
  const late = estimatedFraction(60_000, 10_000);
  NodeAssert.ok(late > 0.96 && late < 0.97, String(late));
  NodeAssert.ok(estimatedFraction(20_000, 10_000) > estimatedFraction(15_000, 10_000));
});

NodeTest.test("counts uploaded bytes against the whole recording", () => {
  const tracker = new ProgressTracker();
  NodeAssert.equal(tracker.upload("job"), null);
  tracker.uploadProgress("job", 250, 1_000);
  NodeAssert.deepEqual(tracker.upload("job"), { stage: "uploading", fraction: 0.25 });
  tracker.uploadEnded("job");
  NodeAssert.equal(tracker.upload("job"), null);
});

NodeTest.test("a transcription reports its fraction, remaining time and engine", () => {
  let time = 0;
  const tracker = new ProgressTracker({ now: () => time });
  tracker.transcriptionStarted("job", 30);
  tracker.audioMeasured("job", 60);
  tracker.engineStarted("job", "cloud");
  // cloud default: 600 + 2000 + 120 * 60 = 9800 ms
  time = 4_900;
  const halfway = tracker.transcription("job");
  NodeAssert.equal(halfway?.stage, "transcribing");
  NodeAssert.ok(halfway?.stage === "transcribing");
  NodeAssert.equal(halfway.fraction, 0.45);
  NodeAssert.equal(halfway.remainingSeconds, 5);
  NodeAssert.equal(halfway.engine, "cloud");
  NodeAssert.equal(halfway.audioSeconds, 60);
  tracker.transcriptionEnded("job");
  NodeAssert.equal(tracker.transcription("job"), null);
});

NodeTest.test("falling back to the next engine never moves the bar back", () => {
  let time = 0;
  const tracker = new ProgressTracker({ now: () => time });
  tracker.transcriptionStarted("job", 60);
  tracker.engineStarted("job", "cloud");
  time = 20_000;
  const before = tracker.transcription("job");
  tracker.engineStarted("job", "local");
  const after = tracker.transcription("job");
  NodeAssert.ok(before?.stage === "transcribing" && after?.stage === "transcribing");
  NodeAssert.equal(after.fraction, before.fraction);
  NodeAssert.equal(after.engine, "local");
  time += 5_000;
  const later = tracker.transcription("job");
  NodeAssert.ok(later?.stage === "transcribing" && later.fraction > after.fraction);
});

NodeTest.test("learns the speed of an engine and keeps it across a restart", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-progress-"));
  const file = NodePath.join(root, "speed.json");
  let time = 0;
  const tracker = new ProgressTracker({ file, now: () => time });
  // A slow host: 2000 + 1000 ms per second of audio, three times the default.
  for (let i = 0; i < 20; i += 1) await tracker.learn("local", 60, 2_000 + 60_000);
  // Too short to say anything about the rate.
  await tracker.learn("local", 2, 100_000);
  const restarted = new ProgressTracker({ file, now: () => time });
  await restarted.load();
  restarted.transcriptionStarted("job", 60);
  restarted.engineStarted("job", "local");
  const estimate = restarted.transcription("job");
  NodeAssert.ok(estimate?.stage === "transcribing");
  // 600 + 1500 + ~1000 * 60
  NodeAssert.ok(Math.abs(estimate.remainingSeconds - 62) <= 1, String(estimate.remainingSeconds));
});

NodeTest.test("a broken speed file keeps the defaults", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "voice-progress-"));
  const file = NodePath.join(root, "speed.json");
  await NodeFSP.writeFile(file, "{not json");
  const tracker = new ProgressTracker({ file, now: () => 0 });
  await tracker.load();
  tracker.transcriptionStarted("job", 10);
  tracker.engineStarted("job", "cloud");
  const estimate = tracker.transcription("job");
  NodeAssert.ok(estimate?.stage === "transcribing");
  NodeAssert.equal(estimate.remainingSeconds, 4);
});
