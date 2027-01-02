import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Story from "effect/ui/testing/Story";

import {
  CheckLinkMint,
  LinkToMachine,
  LoadLinkMachines,
} from "../../cloud/cloudConnectionCommands.ts";
import { LinkSeveralDialog, LinkSeveralMessage } from "./LinkSeveralDialog.ts";

const machine = (n: number) => ({
  environmentId: EnvironmentId.make(`env-${n}`),
  label: `Box ${n}`,
  machine: "server" as const,
  connected: true,
  connectOnly: false,
  urls: [`https://box-${n}.example.com`],
});
const machines = [1, 2, 3, 4, 5].map(machine);

describe("LinkSeveralDialog", () => {
  it.effect("links four machines at a time and keeps the failed ones picked", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(LinkSeveralDialog, { sourceLabel: "Laptop", linked: [] });
      s.resolve(LoadLinkMachines, machines);
      for (const entry of machines) {
        s.resolve(CheckLinkMint, { environmentId: entry.environmentId, mintable: true });
      }
      s.send(LinkSeveralMessage.PressedSelectAll()).send(LinkSeveralMessage.PressedLink());
      // Four pairings run at once, as client-runtime's runLinkBatch.
      assert.strictEqual(s.model.linking.length, 5);
      assert.deepStrictEqual(s.model.queue, [EnvironmentId.make("env-5")]);

      s.resolve(LinkToMachine, { error: null, mintFailed: false });
      // The finished one starts the fifth.
      assert.deepStrictEqual(s.model.queue, []);
      for (let index = 0; index < 3; index += 1) {
        s.resolve(LinkToMachine, { error: null, mintFailed: false });
      }
      s.resolve(LinkToMachine, { error: ["No pairing code"], mintFailed: true });
      assert.deepStrictEqual(s.model.linking, []);
      assert.deepStrictEqual(s.model.selected, [EnvironmentId.make("env-5")]);
    }),
  );
});
