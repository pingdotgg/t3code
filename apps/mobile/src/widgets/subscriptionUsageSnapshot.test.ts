import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import {
  applyServerProviderCheckStamps,
  applyUsageLimitSourceCheckStamps,
  serverProviderCheckStamps,
  usageLimitSourceCheckStamps,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { Children, isValidElement, type ReactNode } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { describe, expect, it } from "vite-plus/test";
import {
  buildSubscriptionUsageSnapshot,
  type SubscriptionUsageSnapshot,
} from "./subscriptionUsageSnapshot";

const checkedAt = "2026-09-05T12:00:00.000Z";
const now = Date.parse(checkedAt);
const window = {
  id: "session",
  kind: "session",
  label: "5 hours",
  usedPercent: 40,
  resetsAt: "2026-09-05T12:10:00.000Z",
} as const;
const limits = { checkedAt, windows: [window] };
const deepLink = "t3code-dev://settings/usage?tab=limits";
function provider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: "private@example.com" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: limits,
    ...overrides,
  };
}
function presentations(providers: readonly ServerProvider[] = [provider()]) {
  return new Map([
    [
      EnvironmentId.make("env"),
      { entry: { target: { label: "Remote" } }, serverConfig: { providers } },
    ],
  ]);
}

// Expo serializes each widget as a standalone function. Run that exact string
// with a recording host so references to app-only helpers fail here too.
function compileWidget(platform: "ios" | "android"): Render {
  const babel: {
    transformFileSync(file: string, options: Record<string, unknown>): { code: string };
  } = NodeModule.createRequire(import.meta.url)("@babel/core");
  const file = platform === "ios" ? "SubscriptionUsage.tsx" : "SubscriptionUsage.android.tsx";
  const { code } = babel.transformFileSync(NodePath.join(__dirname, file), {
    cwd: NodePath.join(__dirname, "../.."),
    configFile: false,
    babelrc: false,
    presets: ["babel-preset-expo"],
    caller: { name: "metro", platform },
  });
  const exports = { default: "" };
  NodeVM.runInNewContext(code, {
    exports,
    require: () => ({ createWidget: (_name: string, layout: string) => layout }),
  });
  const components = "HStack VStack ProgressView Spacer Text Box Button Column Image Row".split(
    " ",
  );
  const modifiers =
    "accessibilityElement accessibilityLabel containerBackground environment fixedSize font foregroundStyle frame layoutPriority lineLimit progressViewStyle tint widgetURL background cornerRadius fillMaxSize fillMaxWidth height padding paddingAll size width".split(
      " ",
    );
  return NodeVM.runInNewContext(`(${exports.default})`, {
    ...Object.fromEntries(components.map((name) => [name, name])),
    ...Object.fromEntries(
      modifiers.map((name) => [name, (...args: unknown[]) => ({ name, args })]),
    ),
    _jsx: jsx,
    _jsxs: jsxs,
    getMaterialColors: () => ({}),
    // The widgets read the clock themselves; pin it to the epoch so pace ticks are exact.
    Date: class extends Date {
      static override now() {
        return 0;
      }
    },
  });
}

type Render = (
  snapshot: SubscriptionUsageSnapshot,
  environment: { widgetFamily?: string; width?: number; height?: number },
) => ReactNode;
function inspect(tree: ReactNode) {
  const labels: string[] = [];
  const progress: number[] = [];
  const styles: unknown[] = [];
  function visit(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (typeof child === "string") labels.push(child.trim());
      if (!isValidElement<{ children?: ReactNode; value: number; modifiers?: unknown[] }>(child))
        return;
      if (child.type === "ProgressView") progress.push(child.props.value);
      styles.push(...(child.props.modifiers ?? []));
      visit(child.props.children);
    });
  }
  visit(tree);
  return { labels, progress, styles };
}

describe("subscription widget snapshots", () => {
  it("uses provider data and its observation time without exposing account emails", () => {
    const snapshot = buildSubscriptionUsageSnapshot(
      presentations([provider({ displayName: "private@example.com" })]),
      deepLink,
    );
    expect(snapshot.checkedAt).toBe(now);
    expect(snapshot.providers[0]).toMatchObject({
      name: "Codex",
      windows: [{ remaining: 60 }],
      expiresAt: now + 10 * 60_000,
    });
    expect(snapshot.url).toBe(deepLink);
    expect(JSON.stringify(snapshot)).not.toContain("private@example.com");
  });
  it("uses the freshest copy of an account across environments before pooling", () => {
    const input = presentations();
    input.set(EnvironmentId.make("other"), {
      entry: { target: { label: "Other" } },
      serverConfig: {
        providers: [
          provider({
            usageLimits: {
              checkedAt: new Date(now + 60_000).toISOString(),
              windows: [{ ...window, usedPercent: 80 }],
            },
          }),
        ],
      },
    });
    const snapshot = buildSubscriptionUsageSnapshot(input, deepLink);
    expect(snapshot.showUsed).toBe(false);
    expect(snapshot.providers[0]?.detail).toBe("Subscription remaining");
    expect(snapshot.providers[0]?.windows[0]?.remaining).toBe(20);

    const usedSnapshot = buildSubscriptionUsageSnapshot(input, deepLink, 6, undefined, true);
    expect(usedSnapshot.showUsed).toBe(true);
    expect(usedSnapshot.providers[0]?.detail).toBe("Subscription used");
    expect(usedSnapshot.providers[0]?.windows[0]?.remaining).toBe(20);
    expect(usedSnapshot.text?.percentUsed).toBe("{used}% used");
    expect(usedSnapshot.text?.used).toBe("used");
  });
  it("extends widget expiry after unchanged polls via check-stamp deltas without resending catalogs", () => {
    const farReset = "2026-09-05T18:00:00.000Z";
    const models = Array.from({ length: 20 }, (_, index) => ({
      slug: `model-${index}`,
      name: `Model ${index}`,
      isCustom: false,
      capabilities: null,
    }));
    const initialProvider = provider({
      models,
      usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
    });
    const initialHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy",
      label: "Team Hub",
      checkedAt,
      accounts: [
        {
          id: "claude-acc",
          driver: ProviderDriverKind.make("claudeAgent"),
          email: "claude@example.com",
          models: ["claude-sonnet"],
          usageLimits: { checkedAt, windows: [{ ...window, resetsAt: farReset }] },
        },
      ],
    };

    const makePresentations = (
      providers: ReadonlyArray<ServerProvider>,
      usageLimitSources: ReadonlyArray<UsageLimitSourceSnapshot>,
    ) =>
      new Map([
        [
          EnvironmentId.make("env"),
          {
            entry: { target: { label: "Remote" } },
            serverConfig: { providers, usageLimitSources },
          },
        ],
      ]);

    const before = buildSubscriptionUsageSnapshot(
      makePresentations([initialProvider], [initialHub]),
      deepLink,
    );
    expect(before.checkedAt).toBe(now);
    expect(before.providers.map((entry) => entry.expiresAt)).toEqual([
      now + 15 * 60_000,
      now + 15 * 60_000,
    ]);

    const tenMinutesLater = "2026-09-05T12:10:00.000Z";
    const tenMinutesLaterMs = Date.parse(tenMinutesLater);
    const providerStamps = serverProviderCheckStamps(
      [initialProvider],
      [
        {
          ...initialProvider,
          checkedAt: tenMinutesLater,
          usageLimits: { ...initialProvider.usageLimits!, checkedAt: tenMinutesLater },
        },
      ],
    );
    const sourceStamps = usageLimitSourceCheckStamps(
      [initialHub],
      [
        {
          ...initialHub,
          checkedAt: tenMinutesLater,
          accounts: [
            {
              ...initialHub.accounts[0]!,
              usageLimits: { ...initialHub.accounts[0]!.usageLimits, checkedAt: tenMinutesLater },
            },
          ],
        },
      ],
    );

    const updatedProviders = applyServerProviderCheckStamps([initialProvider], providerStamps);
    const updatedSources = applyUsageLimitSourceCheckStamps([initialHub], sourceStamps);
    expect(updatedProviders[0]?.models).toBe(models);
    expect(updatedSources[0]?.accounts[0]?.models).toBe(initialHub.accounts[0]?.models);

    const after = buildSubscriptionUsageSnapshot(
      makePresentations(updatedProviders, updatedSources),
      deepLink,
    );
    expect(after.checkedAt).toBe(tenMinutesLaterMs);
    expect(after.providers.map((entry) => entry.expiresAt)).toEqual([
      tenMinutesLaterMs + 15 * 60_000,
      tenMinutesLaterMs + 15 * 60_000,
    ]);
  });
  it("keeps widget labels, accessibility and bar fill consistent when switching quota modes", () => {
    const iosWidget = compileWidget("ios");
    const androidWidget = compileWidget("android");
    for (const showUsed of [undefined, true]) {
      const snapshot: SubscriptionUsageSnapshot = {
        ...(showUsed ? { showUsed } : {}),
        checkedAt: 0,
        providers: [
          {
            name: "Codex",
            detail: showUsed ? "Subscription used" : "Subscription remaining",
            totalWindows: 2,
            expiresAt: Number.MAX_SAFE_INTEGER,
            windows: [
              { label: "Session", remaining: 70, reset: "Soon" },
              { label: "Weekly", remaining: 8, reset: "Tomorrow" },
            ],
          },
        ],
      };
      const percent = showUsed ? 92 : 8;
      const suffix = showUsed ? "used" : "left";
      for (const widgetFamily of ["accessoryRectangular", "systemMedium"]) {
        const view = inspect(iosWidget(snapshot, { widgetFamily }));
        expect(view.labels).toContain(`${percent}% ${suffix}`);
        expect(view.progress).toEqual(
          widgetFamily === "accessoryRectangular"
            ? [percent / 100]
            : [showUsed ? 0.3 : 0.7, percent / 100],
        );
        expect(view.styles).toContainEqual({
          name: "accessibilityLabel",
          args: [
            expect.stringContaining(
              `Weekly, ${percent} percent ${showUsed ? "used" : "remaining"}`,
            ),
          ],
        });
      }
      const android = inspect(androidWidget(snapshot, { width: 328, height: 200 }));
      expect(android.labels).toContain(`${percent}%`);
      expect(android.labels).toContain(suffix);
      // A 328 dp widget leaves 200 dp for the wide layout's bar.
      expect(android.styles).toContainEqual({
        name: "size",
        args: [2 * percent, expect.any(Number)],
      });
    }
  });

  it("mirrors the Android refill hatch and pace tick when showing usage consumed", () => {
    const androidWidget = compileWidget("android");
    const durationMs = 60 * 60 * 1000;
    // 60% left with a 25% refill, a quarter of the window still to run.
    const render = (showUsed: boolean) => {
      const { styles } = inspect(
        androidWidget(
          {
            showUsed,
            checkedAt: 0,
            providers: [
              {
                name: "Codex",
                detail: "Pro",
                totalWindows: 1,
                expiresAt: Number.MAX_SAFE_INTEGER,
                windows: [
                  {
                    label: "Weekly",
                    remaining: 60,
                    reset: "Tomorrow",
                    accounts: [
                      {
                        name: "Codex",
                        remaining: 60,
                        refill: 25,
                        resetsAt: durationMs / 4,
                        durationMs,
                      },
                    ],
                  },
                ],
              },
            ],
          },
          { width: 328, height: 200 },
        ),
      );
      const values = (name: string) =>
        styles.flatMap((style) => {
          const modifier = style as { name?: string; args?: unknown[] };
          return modifier.name === name && typeof modifier.args?.[0] === "number"
            ? [modifier.args[0]]
            : [];
        });
      return { sizes: values("size"), widths: values("width") };
    };
    const left = render(false);
    const used = render(true);
    // Compare the two modes with each other so the test does not depend on the widget's layout.
    const only = (a: number[], b: number[]) => a.filter((value) => !b.includes(value));
    const [fillLeft = 0] = only(left.sizes, used.sizes);
    const [fillUsed = 0] = only(used.sizes, left.sizes);
    const bar = fillLeft + fillUsed;
    expect(fillUsed / bar).toBeCloseTo(0.4);
    // The hatch is a quarter of the bar in both modes.
    expect(left.sizes).toContain(bar / 4);
    expect(used.sizes).toContain(bar / 4);
    const [tickLeft = 0] = only(left.widths, used.widths);
    const [hatchOffset = 0, tickUsed = 0] = only(used.widths, left.widths).sort((a, b) => a - b);
    // Consumed mode starts the hatch where the refill will pull the fill back to, and
    // moves the pace tick from time left (25%) to time elapsed (75%).
    expect(hatchOffset).toBeCloseTo(fillUsed - bar / 4);
    expect(tickUsed - tickLeft).toBeCloseTo(bar / 2);
  });
});
