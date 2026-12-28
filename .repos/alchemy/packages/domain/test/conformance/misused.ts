import { it } from "@effect/vitest";
import { libraryRunGroups, misuseGroups } from "./misuse.ts";
import { check } from "./run.ts";

/**
 * One part of the misuse tables: each function of the library the prover
 * models, called in ways a handler should not call it. They are long, so
 * `pnpm test:coverage` sets MISUSE and runs the parts side by side.
 */
export const misused = (part: number, parts: number) => {
  if (!process.env.MISUSE) return it.skip("the misuse tables run with MISUSE set", () => {});
  const groups = [
    ...misuseGroups(process.env.MISUSE_MODULES?.split(",")),
    ...(process.env.MISUSE_MODULES ? [] : libraryRunGroups()),
  ];
  const mine = groups.filter((_, index) => index % parts === part);
  if (mine.length === 0) return it.skip("no misuse table falls in this part", () => {});
  check(mine);
};
