import { describe, expect, it } from "vite-plus/test";

import { resolveComposerSendPresentation } from "./composerSendPresentation";

const idle = {
  editingQueuedMessage: false,
  running: false,
  canSteer: false,
  followUpBehavior: "queue",
  deliveryDeferred: false,
} as const;

describe("resolveComposerSendPresentation", () => {
  it("never promises steering the provider cannot do", () => {
    const presentation = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: false,
      followUpBehavior: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.offersFollowUpChoice).toBe(false);
  });

  it("defaults markup drafts to steering while offering queue as an explicit alternate", () => {
    const steerable = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: true,
      followUpBehavior: "queue",
      preferSteer: true,
    });
    expect(steerable.label).toBe("Steer");
    expect(steerable.action).toBe("steer");
    expect(steerable.alternate).toBe("queue");
    expect(steerable.offersFollowUpChoice).toBe(true);

    const blocked = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: false,
      followUpBehavior: "queue",
      preferSteer: true,
    });
    expect(blocked.label).toBe("Choose how to send this message");
    expect(blocked.icon).toBe("ellipsis");
    expect(blocked.action).toBeNull();
    expect(blocked.alternate).toBe("queue");
    expect(blocked.offersFollowUpChoice).toBe(true);
  });
});
