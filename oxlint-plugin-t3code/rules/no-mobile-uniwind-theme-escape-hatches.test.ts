import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const guardedMobileFile = createOxlintRuleHarness("t3code/no-mobile-uniwind-theme-escape-hatches", {
  filename: "apps/mobile/src/features/settings/NewThemeSurface.tsx",
});
const reviewedInteropFile = createOxlintRuleHarness(
  "t3code/no-mobile-uniwind-theme-escape-hatches",
  {
    filename: "apps/mobile/src/features/home/HomeHeader.tsx",
    ruleOptions: [{ allowUniwindTheme: true }],
  },
);

describe("t3code/no-mobile-uniwind-theme-escape-hatches", () => {
  guardedMobileFile.valid(
    "allows unrelated imports with legacy hook names",
    `
      import { useThemeColor } from "./unrelated-library";

      export const foreground = useThemeColor();
    `,
  );

  guardedMobileFile.valid(
    "allows erased type-only theme imports",
    `
      import type { useCSSVariable } from "uniwind";
      import { type useCSSVariable as CSSVariableHook } from "uniwind";
      import type { useThemeColor } from "../../../hooks/useThemeColor";
      import type { useUniwindTheme } from "../../../lib/useUniwindTheme";

      export type ThemeHooks = [
        typeof useCSSVariable,
        typeof CSSVariableHook,
        typeof useThemeColor,
        typeof useUniwindTheme,
      ];
    `,
  );

  guardedMobileFile.valid(
    "allows appearance words in ordinary copy",
    `
      const message = "Set dark mode manually";
      const detail = "For dark: high contrast mode is available";
      const label = <Text accessibilityLabel="Light theme">Theme</Text>;
    `,
  );

  reviewedInteropFile.valid(
    "allows reviewed native interop boundaries",
    `
      import { useUniwindTheme } from "../../lib/useUniwindTheme";

      export const foreground = useUniwindTheme().colors.foreground;
    `,
  );

  reviewedInteropFile.invalid(
    "still reports appearance variants in reviewed interop boundaries",
    `const surface = <View className="bg-white dark:bg-black" />;`,
  );

  guardedMobileFile.invalid(
    "reports new React theme subscriptions",
    `
      import { useCSSVariable } from "uniwind";

      export const foreground = useCSSVariable("--color-foreground");
    `,
    (output) => {
      assert.match(output, /semantic className/);
    },
  );

  guardedMobileFile.invalid(
    "reports the retired theme color hook",
    `
      import { useThemeColor } from "../../../hooks/useThemeColor";

      export const foreground = useThemeColor({}, "foreground");
    `,
    (output) => {
      assert.match(output, /replaced by semantic Uniwind classes/);
    },
  );

  guardedMobileFile.invalid(
    "reports unreviewed native interop subscriptions",
    `
      import { useUniwindTheme } from "../../../lib/useUniwindTheme";

      export const foreground = useUniwindTheme().colors.foreground;
    `,
    (output) => {
      assert.match(output, /native\/third-party interop boundary/);
    },
  );

  guardedMobileFile.invalid(
    "reports appearance variants in string literals",
    `const surface = <View className="bg-white dark:bg-black" />;`,
    (output) => {
      assert.match(output, /registered custom themes/);
    },
  );

  guardedMobileFile.invalid(
    "reports appearance variants in template literals",
    "const className = `bg-black light:bg-white`;",
  );

  guardedMobileFile.invalid(
    "reports namespace CSS variable subscriptions",
    `
      import * as Uniwind from "uniwind";

      export const foreground = Uniwind.useCSSVariable("--color-foreground");
    `,
  );

  guardedMobileFile.invalid(
    "reports destructured namespace CSS variable subscriptions",
    `
      import * as Uniwind from "uniwind";

      const { useCSSVariable: resolveVariable } = Uniwind;
      export const foreground = resolveVariable("--color-foreground");
    `,
  );
});
