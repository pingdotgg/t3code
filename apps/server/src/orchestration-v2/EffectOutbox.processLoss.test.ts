import { describe, expect, it } from "vite-plus/test";

import {
  OrchestrationEffectRequestV2,
  PROCESS_BOUND_EFFECT_TYPES,
  REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS,
} from "./EffectOutbox.ts";

// reconcileAfterProcessLoss cancels process-bound rows and requeues replay-safe ones. A type in
// neither set stays `running` forever after a crash; a type in both is cancelled and never replayed.
describe("effect types after process loss", () => {
  const effectTypes = OrchestrationEffectRequestV2.members.map(
    (member) => member.fields.type.literal,
  );
  const processBound = new Set<string>(PROCESS_BOUND_EFFECT_TYPES);
  const replaySafe = new Set<string>(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS);

  it("puts every effect type in exactly one set", () => {
    const inNeither = effectTypes.filter(
      (type) => !processBound.has(type) && !replaySafe.has(type),
    );
    const inBoth = effectTypes.filter((type) => processBound.has(type) && replaySafe.has(type));
    expect({ inNeither, inBoth }).toEqual({ inNeither: [], inBoth: [] });
  });

  it("lists each effect type once", () => {
    expect(processBound.size).toBe(PROCESS_BOUND_EFFECT_TYPES.length);
    expect(replaySafe.size).toBe(REPLAY_SAFE_EFFECT_TYPES_AFTER_PROCESS_LOSS.length);
    expect(new Set(effectTypes).size).toBe(effectTypes.length);
  });
});
