import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { Children, isValidElement, type ReactNode } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { expect, it } from "vite-plus/test";
import type { SubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";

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
          expect.stringContaining(`Weekly, ${percent} percent ${showUsed ? "used" : "remaining"}`),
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
  for (const showUsed of [false, true]) {
    const snapshot: SubscriptionUsageSnapshot = {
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
    };
    const { styles } = inspect(androidWidget(snapshot, { width: 328, height: 200 }));
    const sizes = (name: string) =>
      styles.flatMap((style) => {
        const modifier = style as { name?: string; args?: unknown[] };
        return modifier.name === name && typeof modifier.args?.[0] === "number"
          ? [modifier.args[0]]
          : [];
      });
    // A 328 dp widget leaves 200 dp for the wide layout's bar: fill, then the 25% refill hatch.
    expect(sizes("size")).toEqual(expect.arrayContaining([showUsed ? 80 : 120, 50]));
    const offsets = sizes("width").filter((value) => value !== 92 && value !== 8);
    // Consumed mode starts the hatch where the refill will pull the fill back to, and
    // moves the pace tick from time left (25%) to time elapsed (75%).
    expect(offsets).toHaveLength(showUsed ? 2 : 1);
    if (showUsed) expect(offsets[0]).toBe(30);
    expect(offsets.at(-1)).toBe(showUsed ? 147.5 : 47.5);
  }
});
