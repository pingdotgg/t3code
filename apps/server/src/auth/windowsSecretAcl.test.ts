import { assert, it } from "@effect/vitest";

import { readOnlyFileEntries } from "./windowsSecretAcl.ts";

const sandbox = "S-1-5-21-1-2-3-1001";
const denied = "S-1-5-21-1-2-3-1002";

it("hands a delivery only the read access a sandbox account would inherit from the directory", () => {
  assert.equal(
    readOnlyFileEntries(
      [
        "D:AI",
        // Applies to the directory alone, so no file inherits it.
        `(A;;FA;;;${denied})`,
        // Modify, as a sandbox setup grants it.
        `(A;OICI;0x1301bf;;;${sandbox})`,
        // Built-in groups are wider than one provider's commands.
        "(A;OICIID;FA;;;BA)",
        "(A;OICI;0x1200a9;;;BU)",
        "(A;OICI;FA;;;WD)",
        // Write without read gives nothing to read with.
        "(A;OICI;0x116;;;S-1-5-21-1-2-3-1003)",
        "(A;OICIIOID;GA;;;CO)",
        `(D;OICI;FR;;;${denied})`,
      ].join(""),
    ),
    `(D;;FR;;;${denied})(A;;FR;;;${sandbox})`,
  );
});

it("hands a delivery to nobody when the directory's list has an entry it cannot carry over", () => {
  assert.equal(
    readOnlyFileEntries(`D:(XD;OICI;FR;;;${denied};(@User.Title == "x"))(A;OICI;FA;;;${sandbox})`),
    "",
  );
});
