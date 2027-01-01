import { startOpeningClientDatabase } from "./lib/launchDatabase";
import { startLaunchReads } from "./lib/launchReads";
import { readLaunchURL } from "./lib/launchURL";

// A bare import in `index.ts` runs this before the slow modules load.
try {
  startLaunchReads();
  startOpeningClientDatabase();
  readLaunchURL().catch(() => undefined);
} catch (error) {
  // Each consumer reads again by itself.
  console.warn("[launch] could not start reading native storage", error);
}
