import { assert, it } from "@effect/vitest";

import { withDecodedBom } from "./AddProjectToMachineDialog.ts";

it("a copied file keeps the UTF-8 byte-order mark its read decoded away", () => {
  assert.strictEqual(withDecodedBom({ contents: "FOO=bar\n", byteLength: 11 }), "﻿FOO=bar\n");
  assert.strictEqual(withDecodedBom({ contents: "FOO=bar\n", byteLength: 8 }), "FOO=bar\n");
  assert.strictEqual(withDecodedBom({ contents: "KEY=é€\n", byteLength: 10 }), "KEY=é€\n");
});
