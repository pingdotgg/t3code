import { EnvironmentId } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import { type ChoiceTarget, scopedChoice } from "./scopedChoice.ts";

const target = (label: string, value: number, blocked: string | null = null) => ({
  environment: {
    environmentId: EnvironmentId.make(label),
    label,
    machine: "server" as const,
    online: true,
  },
  value,
  blocked,
});
const read = (
  ...targets: ReadonlyArray<ChoiceTarget<ReturnType<typeof target>["environment"], number>>
) => scopedChoice(targets, mFallback);

it("has no value while environments differ, and writes only where it changes", () => {
  const state = read(target("Desk", 60), target("Lab", 300));
  expect(state).toMatchObject({ value: null, note: null, disabled: false });
  expect(state.writes(300).map(({ label }) => label)).toEqual(["Desk"]);
});

it("leaves out an environment that can't be changed and says so", () => {
  const state = read(target("Desk", 60), target("Lab", 300, "View only"));
  expect(state).toMatchObject({ value: 60, note: "Can't change Lab", disabled: false });
  expect(state.writes(900).map(({ label }) => label)).toEqual(["Desk"]);
  expect(read(target("Lab", 300, "View only"))).toMatchObject({
    value: 300,
    note: "View only",
    disabled: true,
  });
});
