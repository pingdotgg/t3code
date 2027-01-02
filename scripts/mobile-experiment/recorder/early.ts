// oxlint-disable effecttsgo/global-date -- measures outside the app's own Effect runtime.
// Runs first in index.ts, before the launch's first credential read. Import nothing slow here.
import { File, Paths } from "expo-file-system";

import type { RecorderRequest } from "./request";

export const FOLDER = "mobile-experiment";
export type Data = Readonly<Record<string, unknown>>;

export const request = ((): RecorderRequest | null => {
  try {
    const found = JSON.parse(new File(Paths.document, FOLDER, "request.json").textSync());
    // A finished experiment can leave an empty request behind.
    return found.run === undefined ? null : found;
  } catch {
    return null;
  }
})();

const events: Array<Data> = [];
export const record = (e: string, data?: Data, t = Date.now()) => {
  if (request === null) return;
  events.push({ e, t, ...data });
};
export const takeEvents = () => events.splice(0);

(globalThis as { __t3Experiment?: object }).__t3Experiment = {
  variant: request?.variant ?? "",
  record,
};

const bundleStart = (globalThis as { __BUNDLE_START_TIME__?: number }).__BUNDLE_START_TIME__;
if (bundleStart !== undefined) {
  record("js:start", undefined, Date.now() - (performance.now() - bundleStart));
}

if (request?.expire) {
  // Only what the app reads changes, so it renews and saves tokens as it would after an hour away.
  const store = (
    globalThis as unknown as {
      expo: {
        modules: {
          ExpoSecureStore: {
            getValueWithKeyAsync: (key: string, options: object) => Promise<string | null>;
          };
        };
      };
    }
  ).expo.modules.ExpoSecureStore;
  const read = store.getValueWithKeyAsync.bind(store);
  const past = Date.now() - 60_000;
  const seen = new Set<string>();
  store.getValueWithKeyAsync = async (key, options) => {
    const value = await read(key, options);
    // The first read of each key is the saved state; later ones see what this launch renewed.
    if (value === null || seen.has(key)) return value;
    seen.add(key);
    let count = 0;
    const text = value.replace(/("expiresAt(?:Epoch)?(?:Ms|Millis)":)\d+/gu, (_, name: string) => {
      count += 1;
      return `${name}${past}`;
    });
    if (count > 0) record("expired", { count });
    return text;
  };
}
