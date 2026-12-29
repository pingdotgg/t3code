import { vi } from "vite-plus/test";

export const ORIGIN = "https://admin.example.test";

/** What stands in for the network. A test replaces `answer`. */
export const network = {
  answer: (request: Request): Promise<Response> =>
    Promise.reject(new Error(`No server is set up for ${request.url}`)),
};

// The auth client keeps the origin and the `fetch` it finds as it loads, so the app comes after.
const stored = new Map<string, string>();
/** The tab's address. A test sets it to land somewhere, and reads where the page went. */
export const tab = { href: `${ORIGIN}/`, left: null as URL | null };
vi.stubGlobal(
  "window",
  Object.assign(new EventTarget(), {
    location: {
      origin: ORIGIN,
      get href() {
        return tab.href;
      },
      assign: (url: URL) => {
        tab.left = url;
      },
    },
    history: {
      replaceState: (_state: unknown, _title: string, url: string) => {
        tab.href = new URL(url, ORIGIN).href;
      },
    },
    sessionStorage: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
      removeItem: (key: string) => void stored.delete(key),
    },
  }),
);
vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
  network.answer(new Request(input, init)),
);
