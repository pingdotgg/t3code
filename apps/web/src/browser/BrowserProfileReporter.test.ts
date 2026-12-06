import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type ProfileReport,
  type ReportedProfiles,
  takeDueProfileReports,
} from "./BrowserProfileReporter";

const first = EnvironmentId.make("environment-1");
const second = EnvironmentId.make("environment-2");
const input = (recordingFrameRate: number) =>
  ({ profiles: [], defaultProfileId: "default", recordingFrameRate }) as unknown as ProfileReport;

describe("takeDueProfileReports", () => {
  it("reports each environment once per session generation and input", () => {
    const reported: ReportedProfiles = new Map();
    const settings = input(10);
    const targets = new Map([
      [first, 1],
      [second, 1],
    ]);

    expect(takeDueProfileReports(reported, targets, settings)).toEqual([first, second]);
    expect(takeDueProfileReports(reported, new Map(targets), settings)).toEqual([]);

    expect(
      takeDueProfileReports(
        reported,
        new Map([
          [first, 2],
          [second, 1],
        ]),
        settings,
      ),
    ).toEqual([first]);
  });
});
