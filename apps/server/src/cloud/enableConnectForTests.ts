import { connectAvailability } from "./connectAvailability.ts";

// Imported first by the tests of dormant Connect code; vitest isolates the flag per test file.
connectAvailability.available = true;
