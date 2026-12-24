import { EnvironmentId } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import { scopedSwitch, type SwitchTarget } from "./scopedSwitch.ts";

const target = (label: string, on: boolean, blocked: string | null = null) => ({
  environment: {
    environmentId: EnvironmentId.make(label),
    label,
    machine: "server" as const,
    online: true,
  },
  on,
  blocked: { on: blocked, off: blocked },
});
const read = (...targets: ReadonlyArray<SwitchTarget<ReturnType<typeof target>["environment"]>>) =>
  scopedSwitch(targets, mFallback);

it("is off while environments differ, and writes only where the value changes", () => {
  const state = read(target("Desk", true), target("Lab", false), target("Mac mini", true));
  expect(state).toMatchObject({ value: false, mixed: true, note: "Mixed · off on Lab" });
  expect(state.writes(true).map(({ label }) => label)).toEqual(["Lab"]);
  expect(state.details).toBe("Desk: On\nLab: Off\nMac mini: On");
});

it("leaves out an environment that can't be changed and says so", () => {
  const state = read(target("Desk", true), target("Lab", false, "View only"));
  expect(state).toMatchObject({
    value: true,
    mixed: false,
    disabled: false,
    note: "Can't change Lab",
    details: "Lab: View only",
  });
  expect(state.writes(false).map(({ label }) => label)).toEqual(["Desk"]);
});

it("is disabled with the reason when no environment can be changed", () => {
  expect(read(target("Lab", true, "View only"))).toMatchObject({
    value: true,
    disabled: true,
    note: "View only",
    details: null,
  });
});
