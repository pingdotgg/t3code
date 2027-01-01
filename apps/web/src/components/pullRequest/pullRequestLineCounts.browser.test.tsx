import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, onTestFinished } from "vite-plus/test";

import "~/index.css";
import { persistClientSettingsPatch } from "~/hooks/useSettings";
import { startI18n, whenLocaleReady } from "~/i18n/runtime";

import { render } from "../../../test/render";
import { ChangeBreakdownGrid } from "./ChangeBreakdownGrid";
import { PullRequestChangeBreakdownStat } from "./PullRequestChangeBreakdownStat";
import { PullRequestDiffStat } from "./pullRequestPresentation";

const none = { additions: 0, deletions: 0 };
const total = { additions: 1338, deletions: 1058 };

it("formats line counts in the app language when the caller passes no formatter", async () => {
  startI18n();
  await persistClientSettingsPatch({ language: "sv" });
  onTestFinished(() => persistClientSettingsPatch({ language: "system" }));
  await whenLocaleReady();

  await using screen = await render(
    <div className="grid gap-4 p-4">
      <div data-testid="list">
        <PullRequestChangeBreakdownStat
          environmentId={EnvironmentId.make("local")}
          reference={{ repository: "pingdotgg/t3code", number: 62551 } as never}
          className="font-mono"
          {...total}
        />
      </div>
      <div data-testid="code">
        <PullRequestDiffStat className="font-mono" {...total} />
      </div>
      <div data-testid="hover">
        <ChangeBreakdownGrid
          breakdown={{ code: total, tests: none, mocks: none, generated: none, docs: none }}
        />
      </div>
    </div>,
    { locale: "sv" },
  );

  const format = new Intl.NumberFormat("sv").format;
  for (const id of ["list", "code", "hover"]) {
    const counts = screen.getByTestId(id).element();
    expect.soft(counts.textContent, id).toContain(`+${format(1338)}`);
    expect.soft(counts.textContent, id).toContain(`-${format(1058)}`);
  }
});
