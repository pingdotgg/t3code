import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { isLaunchingThread } from "./threadOrigin.ts";

const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");
const threadId = ThreadId.make("launcher");

it("matches the launching thread by its environment as well as its id", () => {
  // A launcher in this environment is recorded without one.
  expect(isLaunchingThread({ threadId }, here, { environmentId: here, threadId })).toBe(true);
  // Thread ids are only unique within an environment.
  expect(isLaunchingThread({ threadId }, here, { environmentId: there, threadId })).toBe(false);
  const linked = { threadId, environmentId: there };
  expect(isLaunchingThread(linked, here, { environmentId: there, threadId })).toBe(true);
  expect(isLaunchingThread(linked, here, { environmentId: here, threadId })).toBe(false);
  expect(isLaunchingThread(undefined, here, { environmentId: here, threadId })).toBe(false);
});
