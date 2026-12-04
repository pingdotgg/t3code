import type { ReactNode } from "react";
import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  Passthrough: ({ children }: { children?: unknown }) => children,
  projectFaviconUrlAtomCalls: 0,
  lastImageOnLoad: undefined as unknown,
  lastImageOnError: undefined as (() => void) | undefined,
  lastImagePlaceholder: undefined as unknown,
}));

vi.mock("react-native", () => ({ View: harness.Passthrough }));
vi.mock("expo-image", () => ({
  Image: (props: {
    source: { uri: string };
    placeholder?: unknown;
    onLoad?: unknown;
    onError?: () => void;
  }) => {
    harness.lastImageOnLoad = props.onLoad;
    harness.lastImageOnError = props.onError;
    harness.lastImagePlaceholder = props.placeholder;
    return <img alt="" src={props.source.uri} />;
  },
}));
vi.mock("./ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("./ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("../state/assets", async () => {
  const { Atom } = await import("effect/reactivity");
  const url = Atom.make<string | null>("https://example.test/favicon.png");
  const missing = Atom.make<string | null>(null);
  return {
    projectFaviconUrlAtom: (target: { readonly cwd: string }) => {
      harness.projectFaviconUrlAtomCalls += 1;
      return target.cwd === "/repo-without-icon" ? missing : url;
    },
  };
});

import { EnvironmentId } from "@t3tools/contracts";

import { HomeFirstPaintReadyContext } from "../features/home/home-first-paint-gate";
import {
  resetProjectFaviconSyncCacheForTests,
  setProjectFaviconSyncReaderForTests,
} from "../lib/projectFaviconDatabaseCache";
import { ProjectFavicon } from "./ProjectFavicon";

it("mounts the favicon image in the first commit", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const commits: string[] = [];
  try {
    await act(async () =>
      root.render(
        <Profiler id="favicon" onRender={(_id, phase) => commits.push(phase)}>
          <ProjectFavicon
            environmentId={EnvironmentId.make("env-1")}
            projectTitle="Project"
            workspaceRoot="/repo"
          />
        </Profiler>,
      ),
    );
    expect(container.querySelector("img")).not.toBeNull();
    expect(commits).toEqual(["mount"]);
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows the next project's icon when a group's own project has none", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const environmentId = EnvironmentId.make("env-1");
  try {
    await act(async () =>
      root.render(
        <ProjectFavicon
          environmentId={environmentId}
          projectTitle="Project"
          workspaceRoot="/repo-without-icon"
          fallbackProjects={[
            {
              environmentId,
              workspaceRoot: "/repo/apps/web",
              faviconPath: null,
              projectIcon: null,
            },
          ]}
        />,
      ),
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "https://example.test/favicon.png",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

it("renders cached data URI synchronously on Home Frame 1 without subscribing to live favicon atoms", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const cachedDataUrl = "data:image/png;base64,iVBORw0KGgoAAAAA";
  harness.projectFaviconUrlAtomCalls = 0;
  harness.lastImageOnLoad = Symbol("unset");
  setProjectFaviconSyncReaderForTests(() => [
    JSON.stringify({
      environmentId: "env-1",
      cwd: "/repo-cached",
      faviconPath: null,
      revision: "r1",
      dataUrl: cachedDataUrl,
    }),
  ]);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <HomeFirstPaintReadyContext value={false}>
          <ProjectFavicon
            environmentId={EnvironmentId.make("env-1")}
            projectTitle="Cached"
            workspaceRoot="/repo-cached"
          />
        </HomeFirstPaintReadyContext>,
      ),
    );
    expect(harness.projectFaviconUrlAtomCalls).toBe(0);
    const frame1Img = container.querySelector("img");
    expect(frame1Img?.getAttribute("src")).toBe(cachedDataUrl);
    expect(container.querySelector("span")).toBeNull();
    // Inline data URIs skip onLoad so they never trigger an extra commit wave.
    expect(harness.lastImageOnLoad).toBeUndefined();

    await act(async () =>
      root.render(
        <HomeFirstPaintReadyContext value={true}>
          <ProjectFavicon
            environmentId={EnvironmentId.make("env-1")}
            projectTitle="Cached"
            workspaceRoot="/repo-cached"
          />
        </HomeFirstPaintReadyContext>,
      ),
    );
    expect(harness.projectFaviconUrlAtomCalls).toBeGreaterThan(0);
    const liveImg = container.querySelector("img");
    // Same DOM img node proves zero unmount/remount across data: -> https:// transition.
    expect(liveImg).toBe(frame1Img);
    expect(liveImg?.getAttribute("src")).toBe("https://example.test/favicon.png");
    expect(harness.lastImagePlaceholder).toEqual({ uri: cachedDataUrl });
    // Cached data URI keeps the image visible without flashing a monogram while remote loads.
    expect(container.querySelector("span")).toBeNull();

    // If the remote URL fails (e.g. offline), keep rendering the cached data URI without flashing a monogram.
    await act(async () => {
      harness.lastImageOnError?.();
    });
    expect(container.querySelector("img")).toBe(frame1Img);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(cachedDataUrl);
    expect(container.querySelector("span")).toBeNull();

    // The cached fallback's own load must not mark the failed remote URL loaded and retry it.
    await act(async () => {
      if (typeof harness.lastImageOnLoad === "function") harness.lastImageOnLoad();
    });
    expect(container.querySelector("img")?.getAttribute("src")).toBe(cachedDataUrl);
  } finally {
    resetProjectFaviconSyncCacheForTests();
    await act(async () => root.unmount());
  }
});
