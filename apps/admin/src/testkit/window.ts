import { vi } from "vite-plus/test";

export const ORIGIN = "https://admin.example.test";

/** What stands in for the network. A test replaces `answer`. */
export const network = {
  answer: (request: Request): Promise<Response> =>
    Promise.reject(new Error(`No server is set up for ${request.url}`)),
};

// The auth client keeps the origin and the `fetch` it finds as it loads, so the app comes after.
vi.stubGlobal("window", Object.assign(new EventTarget(), { location: { origin: ORIGIN } }));
vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
  network.answer(new Request(input, init)),
);
