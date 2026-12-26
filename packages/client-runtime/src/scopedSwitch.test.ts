import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "@effect/vitest";

import { mixedSettingNote, withMixedSwitchNote } from "./scopedSwitch.ts";

const target = (label: string, on: boolean, project: string | null = null) => ({
  environmentId: EnvironmentId.make(label),
  projectId: project === null ? null : ProjectId.make(project),
  label,
  on,
});
const checkout = (label: string, project: string, workspaceRoot: string) => ({
  environmentId: EnvironmentId.make(label),
  id: ProjectId.make(project),
  workspaceRoot,
});
// Bidi isolates wrap every name; the assertions read better without them.
const plain = (note: string | null) => note?.replace(/[\u2066-\u2069]/g, "") ?? null;

describe("mixedSettingNote", () => {
  it("names the environments a mixed switch is on and off for", () => {
    expect(
      plain(
        mixedSettingNote(
          [target("laptop", true), target("vps", false), target("ci", false)],
          [],
          mSource,
        ),
      ),
    ).toBe("On for laptop · Off for vps, ci");
    expect(mixedSettingNote([target("laptop", true), target("vps", true)], [], mSource)).toBeNull();
  });

  it("names checkouts by folder only where one environment's checkouts differ", () => {
    expect(
      plain(
        mixedSettingNote(
          [
            target("laptop", true, "a"),
            target("laptop", false, "b"),
            target("vps", false, "c"),
            target("vps", false, "d"),
          ],
          [
            checkout("laptop", "a", "/home/me/code/app"),
            checkout("laptop", "b", "C:\\work\\app-wt\\"),
            checkout("vps", "c", "/srv/app"),
            checkout("vps", "d", "/srv/app-2"),
          ],
          mSource,
        ),
      ),
    ).toBe("On for laptop (code/app) · Off for laptop (work/app-wt), vps");
  });

  it("keeps a switch row's text and adds the note on its own line only while mixed", () => {
    const targets = [
      {
        environment: target("laptop", true),
        projectId: null,
        settings: { days: 7 as number | null },
      },
      { environment: target("vps", true), projectId: null, settings: { days: null } },
    ];
    const text = (row: string | undefined, on: (settings: { days: number | null }) => boolean) =>
      plain(withMixedSwitchNote(row, targets, on, [], mSource) ?? null);
    expect(text(undefined, ({ days }) => days !== null)).toBe("On for laptop · Off for vps");
    expect(text("Why.", ({ days }) => days !== null)).toBe("Why.\nOn for laptop · Off for vps");
    expect(text("Why.", () => true)).toBe("Why.");
  });
});
