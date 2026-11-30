import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { createModelCapabilities, createModelSelection } from "@t3tools/shared/model";
import { expect } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { makeThreadFixture } from "~/test-fixtures";

export const tvTestId = EnvironmentId.make("tv-test");
const checkedAt = "2026-09-01T07:00:00.000Z";
export const tvTestProjects: readonly EnvironmentProject[] = [
  "Y3 Code",
  "MateTV",
  "cine-relay",
].map((title, index) => ({
  id: ProjectId.make(index === 0 ? "project" : `project-${index}`),
  environmentId: tvTestId,
  title,
  workspaceRoot: `/repo/${title.toLowerCase().replaceAll(" ", "-")}`,
  defaultModelSelection: null,
  scripts: [],
  createdAt: checkedAt,
  updatedAt: checkedAt,
}));

const capabilities = createModelCapabilities({
  optionDescriptors: [
    {
      id: "effort",
      label: "Reasoning",
      role: "reasoning",
      type: "select",
      currentValue: "low",
      options: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
    },
    {
      id: "service_tier",
      label: "Service Tier",
      type: "select",
      currentValue: "standard",
      options: [
        { id: "standard", label: "Standard" },
        { id: "fast", label: "Fast" },
      ],
    },
  ],
});

export const tvTestProvider: ServerProvider = {
  driver: ProviderDriverKind.make("codex"),
  instanceId: ProviderInstanceId.make("codex"),
  displayName: "Codex",
  auth: { status: "authenticated" },
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  checkedAt,
  slashCommands: [],
  skills: [],
  models: ["Sol", "Luna", "Mini", "Spark", "Turbo", "Pro"].map((variant) => ({
    slug: `gpt-6.2-${variant.toLowerCase()}`,
    name: `GPT-6.2 ${variant}`,
    capabilities,
    isCustom: false,
  })),
  usageLimits: {
    checkedAt,
    windows: [
      { id: "session", kind: "session", label: "Session quota", usedPercent: 33 },
      { id: "weekly", kind: "weekly", label: "Weekly quota", usedPercent: 19 },
    ],
  },
};

const tvTestModel = createModelSelection(tvTestProvider.instanceId, "gpt-6.2-sol", [
  { id: "effort", value: "low" },
]);

export function tvTestThread(index = 0) {
  const project = tvTestProjects[index % tvTestProjects.length]!;
  return makeThreadFixture({
    id: ThreadId.make(`thread-${index}`),
    environmentId: tvTestId,
    projectId: project.id,
    title: ["Refine the MateTV workspace", "Review the release", "Reconnect after wake"][
      index % 3
    ]!,
    branch: "feat/mate-tv-remote",
    modelSelection: tvTestModel,
    latestRun: {
      runId: RunId.make(`run-${index}`),
      status: "completed",
      requestedAt: checkedAt,
      startedAt: checkedAt,
      completedAt: checkedAt,
      assistantMessageId: null,
    },
    updatedAt: new Date().toISOString(),
  });
}

export async function tvTestViewport() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await page.viewport(1280, 720);
  return { [Symbol.asyncDispose]: () => page.viewport(width, height) };
}

export function tvTestLightTheme() {
  const root = document.documentElement;
  const wasDark = root.classList.contains("dark");
  const scheme = root.style.colorScheme;
  root.classList.remove("dark");
  root.style.colorScheme = "light";
  return {
    [Symbol.dispose]() {
      root.classList.toggle("dark", wasDark);
      root.style.colorScheme = scheme;
    },
  };
}

export function expectDarkTvPopup(element: Element) {
  const { backgroundColor, backgroundImage, colorScheme } = getComputedStyle(element);
  expect(colorScheme).toBe("dark");
  expect(backgroundImage).toContain("linear-gradient");
  // An opaque base prevents high-contrast text behind the gradient from showing through.
  expect(backgroundColor).toMatch(/^rgb\(\d+, \d+, \d+\)$/);
  const colors = (backgroundColor + backgroundImage).matchAll(/rgba?\((\d+), (\d+), (\d+)/g);
  for (const [, red, green, blue] of colors) {
    expect(0.2126 * Number(red) + 0.7152 * Number(green) + 0.0722 * Number(blue)).toBeLessThan(48);
  }
}

export function expectInside(element: Element, container?: Element) {
  const bounds = element.getBoundingClientRect();
  const outer = container?.getBoundingClientRect();
  expect(bounds.width).toBeGreaterThan(0);
  expect(bounds.height).toBeGreaterThan(0);
  expect(bounds.left).toBeGreaterThanOrEqual(outer?.left ?? 0);
  expect(bounds.right).toBeLessThanOrEqual(outer?.right ?? window.innerWidth);
  expect(bounds.top).toBeGreaterThanOrEqual(outer?.top ?? 0);
  expect(bounds.bottom).toBeLessThanOrEqual(outer?.bottom ?? window.innerHeight);
}
