import { assert, it } from "@effect/vitest";

import { readOnlyFileEntries } from "./windowsSecretAcl.ts";

it("hands a delivery only the read access a file would inherit from the directory", () => {
  const sandbox = "S-1-5-21-1-2-3-1001";
  assert.equal(
    readOnlyFileEntries(
      [
        "D:AI",
        // Applies to the directory alone, so no file inherits it.
        "(A;;FA;;;WD)",
        "(A;CI;FA;;;AU)",
        // Modify, as a sandbox setup grants it.
        `(A;OICI;0x1301bf;;;${sandbox})`,
        "(A;OICIID;FA;;;BA)",
        // Write without read gives nothing to read with.
        "(A;OICI;0x116;;;BU)",
        "(A;OICIIOID;GA;;;CO)",
        "(D;OICI;FR;;;S-1-5-21-1-2-3-1002)",
      ].join(""),
    ),
    `(D;;FR;;;S-1-5-21-1-2-3-1002)(A;;FR;;;${sandbox})(A;;FR;;;BA)`,
  );
});
