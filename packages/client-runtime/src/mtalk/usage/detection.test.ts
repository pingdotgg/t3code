import { expect, it, vi } from "vite-plus/test";
import { readUsageDetection } from "./detection.ts";

it("never calls the new detection RPC on an older server, so manual sources remain available", async () => {
  const request = vi.fn(async () => ({ hubs: [] }));
  expect(await readUsageDetection({}, request)).toBeNull();
  expect(await readUsageDetection(undefined, request)).toBeNull();
  expect(request).not.toHaveBeenCalled();
  expect(await readUsageDetection({ mtalkUsageDetection: true }, request)).toEqual({ hubs: [] });
  expect(request).toHaveBeenCalledOnce();
});
