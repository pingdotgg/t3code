import type { BackgroundActivity } from "@t3tools/client-runtime/rpc";

/**
 * Low Power Mode / Battery Saver as a reporter source. expo-battery's Android receiver is
 * unregistered while backgrounded and the missed broadcast is not replayed, so the mode is read
 * again on each return to `active`. A read only lands if no newer read or event came after it.
 */
export function makeLowPowerModeSource(platform: {
  readonly read: () => Promise<boolean>;
  readonly onEvent: (listener: (enabled: boolean) => void) => () => void;
  readonly onActive: (listener: () => void) => () => void;
}): BackgroundActivity.LowPowerModeSource {
  return {
    current: () => undefined,
    onChange: (listener) => {
      let active = true;
      let latest = 0;
      const read = () => {
        const seq = ++latest;
        platform.read().then(
          (enabled) => {
            if (active && seq === latest) listener(enabled);
          },
          () => {},
        );
      };
      const removeEvent = platform.onEvent((enabled) => {
        latest += 1;
        listener(enabled);
      });
      const removeActive = platform.onActive(read);
      read();
      return () => {
        active = false;
        removeEvent();
        removeActive();
      };
    },
  };
}
