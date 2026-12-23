import { describe, expect, it, vi } from "vite-plus/test";

import type { OpenVsxThemeExtension, OpenVsxThemeSort } from "@t3tools/shared/openVsxThemes";
import { createThemeSearch, type ThemeSearchView } from "./ThemeSearchSection";

interface Request {
  readonly query: string;
  readonly sortBy: OpenVsxThemeSort | undefined;
  readonly signal: AbortSignal | undefined;
  resolve(results: OpenVsxThemeExtension[]): void;
  reject(cause: unknown): void;
}

function setup() {
  vi.useFakeTimers();
  const requests: Request[] = [];
  const search = (
    query: string,
    options: { signal?: AbortSignal; sortBy?: OpenVsxThemeSort } = {},
  ) =>
    new Promise<OpenVsxThemeExtension[]>((resolve, reject) => {
      requests.push({ query, sortBy: options.sortBy, signal: options.signal, resolve, reject });
    });
  const view = {
    results: null as ReadonlyArray<OpenVsxThemeExtension> | null,
    error: null as string | null,
    isSearching: false,
  };
  const sink: ThemeSearchView = {
    setResults: (results) => {
      view.results = results;
    },
    setError: (error) => {
      view.error = error;
    },
    setIsSearching: (isSearching) => {
      view.isSearching = isSearching;
    },
  };
  const session = new AbortController();
  const themeSearch = createThemeSearch(sink, session.signal, search);
  return {
    requests,
    view,
    session,
    themeSearch,
    [Symbol.dispose]: () => vi.useRealTimers(),
  };
}

const extension = (name: string) => ({ name }) as OpenVsxThemeExtension;
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("createThemeSearch", () => {
  it("searches once the typed query settles", async () => {
    using env = setup();
    env.themeSearch.setQuery("dra");
    env.themeSearch.setQuery("dracula ");
    await vi.advanceTimersByTimeAsync(349);
    expect(env.requests).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(env.requests.map((request) => request.query)).toEqual(["dracula"]);
    expect(env.view.isSearching).toBe(true);

    env.requests[0]!.resolve([extension("Dracula")]);
    await flush();
    expect(env.view.results).toEqual([extension("Dracula")]);
    expect(env.view.isSearching).toBe(false);
  });
});
