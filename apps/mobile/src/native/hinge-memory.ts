import type { NativeLayoutMetrics } from "../lib/reserved-regions";

/** What earlier launches found out about this phone's hinge. */
export function createHingeMemory(phone: {
  /** Null on a device that does not wait for a hinge, or does not name its model. */
  readonly modelId: string | null;
  /** The saved model without a hinge, or undefined until the preferences are read. */
  readonly savedModel: () => string | null | undefined;
  readonly saveModel: (modelId: string | null) => void;
  readonly launchIsSettled: () => boolean;
  readonly whenLaunchSettled: () => Promise<void>;
}) {
  const { modelId } = phone;
  let withoutHinge: boolean | undefined;

  /**
   * Whether this phone model is known to have no hinge. UIKit says nothing on such a phone, so the
   * native view only reports it after a pause, and a launch would wait for that.
   */
  const knownWithoutHinge = (): boolean => {
    if (withoutHinge === undefined) {
      const saved = phone.savedModel();
      if (saved === undefined) return false;
      withoutHinge = modelId !== null && saved === modelId;
    }
    return withoutHinge;
  };

  /**
   * Keeps what the metrics say about the hinge for the next launch, and draws them. A phone known to
   * have no hinge already has the layout they describe, so its redraw waits for the first frame.
   */
  const receiveLayoutMetrics = (metrics: NativeLayoutMetrics, draw: () => void): void => {
    const known = knownWithoutHinge();
    const { hasHinge } = metrics;
    if (modelId !== null && hasHinge === known) {
      withoutHinge = !hasHinge;
      phone.saveModel(hasHinge ? null : modelId);
    }
    if (known && hasHinge !== true && !phone.launchIsSettled()) {
      void phone.whenLaunchSettled().then(draw);
    } else draw();
  };

  return { knownWithoutHinge, receiveLayoutMetrics };
}
