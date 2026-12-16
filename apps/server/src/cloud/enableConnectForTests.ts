import { connectAvailability } from "./connectAvailability.ts";

// Imported first by the tests of dormant Connect code; vitest isolates the flag per test file.
if (process.env.VITEST === undefined) {
  throw new Error("enableConnectForTests.ts is for tests only: J4 Code ships without T3 Connect.");
}
connectAvailability.available = true;
