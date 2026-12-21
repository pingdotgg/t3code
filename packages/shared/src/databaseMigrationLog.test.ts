import { describe, expect, it } from "vite-plus/test";

import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE as STEP,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE as FINISH,
} from "./databaseMigrationLog.ts";

describe("databaseMigrationProgress", () => {
  it.each([
    [`${STEP} (2 of 7)\n  progress: 2 of 7\n`, { current: 2, total: 7 }],
    [`${STEP} (2 of 7, long step)\n  progress: 2 of 7\n`, { current: 2, total: 7, long: true }],
    [`${STEP} progress="1 of 7"\n${STEP} progress="2 of 7"`, { current: 2, total: 7 }],
    [`{"message":"${STEP}","progress":"3 of 7"}`, { current: 3, total: 7 }],
    [`${STEP} progress="2 of 7"\n${FINISH}`, null],
  ])("reads the current complete progress from %s", (output, expected) => {
    expect(databaseMigrationProgress(output)).toEqual(expected);
  });
});
