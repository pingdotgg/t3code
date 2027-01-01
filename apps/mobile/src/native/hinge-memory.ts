import type { NativeLayoutMetrics } from "../lib/reserved-regions";

/** What earlier launches found out about this phone's hinge. */
export function createHingeMemory(phone: {
  /** Null on a device that does not wait for a hinge, or does not name its model. */
  readonly modelId: string | null;
  /** The saved model without a hinge, or undefined until the preferences are read. */
  readonly savedModel: () => string | null | undefined;
  readonly saveModel: (modelId: string | null) => void;
  /** The window is too narrow for columns, whatever the phone is. */
  readonly isNarrow: () => boolean;
  readonly launchIsSettled: () => boolean;
  readonly whenLaunchSettled: () => Promise<void>;
  /** Resolves to whether a hinge that is there had time to show up, false if the app was left. */
  readonly hingeHadTime: () => Promise<boolean>;
}) {
  const { modelId } = phone;
  let saved: string | null | undefined;
  let withoutHinge: boolean | undefined;
  let sawHinge = false;
  let deciding = false;

  // Read once: the preferences in memory do not follow what `saveModel` writes.
  const readSaved = () => {
    if (saved === undefined) saved = phone.savedModel();
    return saved;
  };
  const save = (next: string | null) => {
    if (readSaved() === next) return;
    saved = next;
    phone.saveModel(next);
  };

  /**
   * Whether this launch can draw as a phone without a hinge. UIKit says nothing on such a phone, so
   * the native view only reports it after a pause. A wide window waits, as it may be an open fold.
   */
  const knownWithoutHinge = (): boolean => {
    if (withoutHinge === undefined) {
      const model = readSaved();
      if (model === undefined) return false;
      // Once per launch: a turned phone must not go back to waiting.
      withoutHinge = modelId !== null && model === modelId && phone.isNarrow();
    }
    return withoutHinge && !sawHinge;
  };

  /**
   * Keeps what the metrics say about the hinge for the next launch, and draws them. A phone known to
   * have no hinge already has the layout they describe, so its redraw waits for the first frame.
   */
  const receiveLayoutMetrics = (metrics: NativeLayoutMetrics, draw: () => void): void => {
    const { hasHinge } = metrics;
    if (modelId !== null && hasHinge === true) {
      sawHinge = true;
      if (readSaved() === modelId) save(null);
    } else if (modelId !== null && hasHinge === false && !sawHinge && !deciding) {
      deciding = true;
      // The native view also says no when a hinge is only slow to report.
      void phone.hingeHadTime().then((hadTime) => {
        if (hadTime && !sawHinge) save(modelId);
      });
    }
    if (hasHinge !== true && knownWithoutHinge() && !phone.launchIsSettled()) {
      void phone.whenLaunchSettled().then(draw);
    } else draw();
  };

  return { knownWithoutHinge, receiveLayoutMetrics };
}
