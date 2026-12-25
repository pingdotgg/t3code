import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { type RejectedSettingsFile, watchRejectedSettingsFiles } from "./rejectedSettingsFiles.ts";

it("shows a problem once until it is fixed, and again when it returns", () => {
  const file: RejectedSettingsFile = {
    environmentId: EnvironmentId.make("one"),
    label: "One",
    path: "/data/settings.json",
    reason: "Expected a valid JSON string",
  };
  const registry = AtomRegistry.make();
  const filesAtom = Atom.make<ReadonlyArray<RejectedSettingsFile>>([file]).pipe(Atom.keepAlive);
  const log: Array<string> = [];
  const stop = watchRejectedSettingsFiles({
    registry,
    filesAtom,
    show: ({ reason }) => {
      log.push(`show ${reason}`);
      return () => log.push(`withdraw ${reason}`);
    },
  });

  registry.set(filesAtom, [{ ...file }]);
  expect(log).toEqual([`show ${file.reason}`]);

  registry.set(filesAtom, []);
  registry.set(filesAtom, [{ ...file }]);
  stop();
  expect(log).toEqual([
    `show ${file.reason}`,
    `withdraw ${file.reason}`,
    `show ${file.reason}`,
    `withdraw ${file.reason}`,
  ]);
});
