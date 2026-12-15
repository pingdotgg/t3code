import { groups } from "./conformance/cases.ts";
import { piped } from "./conformance/dual.ts";
import { check } from "./conformance/run.ts";

// The second part of the functions written both ways: `Dual.1.test.ts` says what they are.
const { groups: derived } = await piped(groups);

check(derived.filter((_, index) => index % 2 === 1));
