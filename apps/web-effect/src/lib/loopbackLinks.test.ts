import { expect, it } from "vite-plus/test";

import { loopbackWebPort, reachableLoopbackUrl } from "./loopbackLinks.ts";

it("opens a link to localhost or [::] at the environment's private address, as apps/web (#51763)", () => {
  expect(loopbackWebPort("http://[::]:8000/")).toBe(8000);
  expect(loopbackWebPort("https://example.com/")).toBeNull();
  expect(
    reachableLoopbackUrl("http://localhost:3000/docs?x=1#top", "http://192.168.1.25:3773"),
  ).toBe("http://192.168.1.25:3000/docs?x=1#top");
  expect(reachableLoopbackUrl("http://[::]:8000/", "http://192.168.1.25:3773")).toBe(
    "http://192.168.1.25:8000/",
  );
  expect(reachableLoopbackUrl("http://[::]:8000/", "http://127.0.0.1:3773")).toBe(
    "http://localhost:8000/",
  );
  expect(reachableLoopbackUrl("http://localhost:3000/", "https://box.example.com")).toBeNull();
  expect(reachableLoopbackUrl("https://example.com/", null)).toBe("https://example.com/");
});
