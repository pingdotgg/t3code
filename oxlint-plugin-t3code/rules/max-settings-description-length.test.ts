import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/max-settings-description-length", {
  filename: "apps/web/src/components/settings/Example.tsx",
});

const long = "Agents ".repeat(30);

describe("t3code/max-settings-description-length", () => {
  rule.valid(
    "does not count dynamic text",
    `const row = <SettingsRow title="Task" description={\`${long.slice(0, 150)}\${prompt}\`} />;`,
  );

  rule.invalid(
    "counts link text inside a JSX description",
    `
      const row = (
        <SettingsRow
          title="Guests"
          description={
            <>
              ${long.slice(0, 150)}{" "}
              <Link to="/docs">${long.slice(0, 60)}</Link>
            </>
          }
        />
      );
    `,
  );

  rule.invalid(
    "counts the text of a named value in a translated description",
    `const row = <SettingsRow title="Theme" description={gt\`${long.slice(0, 150)}\${{ providers: "${long.slice(0, 60)}" }}\`} />;`,
  );

  rule.invalid(
    "reads a translated description with context",
    `const row = <SettingsRow title="Theme" description={gt({ context: "setting" })\`${long}\`} />;`,
  );

  rule.valid(
    "does not guess between constants that share a name",
    `
      function A() {
        const copy = msg("Short");
        return <SettingsRow title="Theme" description={m(copy)} />;
      }
      function B() {
        const copy = msg("${long}");
        return <div>{m(copy)}</div>;
      }
    `,
  );

  rule.invalid(
    "follows a message constant declared in the same file",
    `
      const row = <SettingsRow title="Theme" description={m(themeCopy)} />;
      const themeCopy = msg("${long}");
    `,
  );

  rule.invalid(
    "reports a long shared description",
    `export const themeDescription = msg\`${long}\`;`,
  );
});
