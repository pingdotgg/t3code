import { assert, it } from "@effect/vitest";
import * as Story from "effect/ui/testing/Story";

import {
  AddHostedBackend,
  HostedPairingMessage,
  HostedPairingView,
  ReadHostedPairing,
} from "./HostedPairingView.ts";

const request = { host: "https://box.example.com", token: "one-time", label: "Build box" };

it("a hosted pairing link adds its backend only once confirmed, and retries after a refusal", () => {
  const s = Story.start(HostedPairingView, {});
  s.resolve(ReadHostedPairing, HostedPairingMessage.ReadRequest({ request }));
  assert.strictEqual(s.model.status, "confirm");
  assert.strictEqual(s.model.origin, "https://box.example.com");
  assert.isFalse(s.pending.some((entry) => entry.command.name === AddHostedBackend.key));

  s.send(HostedPairingMessage.PressedAdd()).keepPending(AddHostedBackend);
  assert.strictEqual(s.model.status, "pairing");
  s.resolve(AddHostedBackend, HostedPairingMessage.FailedPairing({ message: "Refused." }));
  assert.deepStrictEqual([s.model.status, s.model.canRetry], ["error", true]);

  s.send(HostedPairingMessage.PressedAdd()).keepPending(AddHostedBackend);
  s.resolve(AddHostedBackend, HostedPairingMessage.SucceededPairing());
  assert.strictEqual(s.model.status, "paired");
});

it("a link whose host is no address fails without offering to send the token", () => {
  const s = Story.start(HostedPairingView, {});
  s.resolve(
    ReadHostedPairing,
    HostedPairingMessage.ReadRequest({ request: { ...request, host: "not a host::" } }),
  );
  assert.deepStrictEqual([s.model.status, s.model.canRetry], ["error", false]);
});
