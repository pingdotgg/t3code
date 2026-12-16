import * as Interpreter from "@alchemy.run/domain/Prove/internal/Interpreter";
import type { Node } from "@alchemy.run/domain/Prove/internal/Value";
import * as Value from "@alchemy.run/domain/Prove/internal/Value";
import { expect, it } from "@effect/vitest";
import * as Data from "effect/Data";

// The interpreter's helpers, on what no file the tables write gives them.

it("what a module holds is the value the prover holds of it", () => {
  expect(Interpreter.fromHost(true, "flag")).toEqual(Value.bool(true));
  expect(Interpreter.fromHost(2n, "big")).toEqual({ _tag: "Big", value: 2n });
  expect(Interpreter.fromHost(null, "none")).toEqual(Value.nil);
  expect(Interpreter.fromHost(undefined, "absent")).toEqual(Value.undef);
  expect(Interpreter.fromHost({ n: 1 }, "record")._tag).toBe("Host");
});

it("a value that is not a class is not one of the library's", () => {
  expect(Interpreter.extendsOneOf({}, [Data.Class])).toBe(false);
  expect(Interpreter.tagOfClass({})).toBeUndefined();
  // A class the library describes is an error where its description says so.
  expect(Interpreter.isError({ error: true })).toBe(true);
  expect(Interpreter.isError(null)).toBe(false);
});

it("a template of plain parts is plain, and a key is named by what it is", () => {
  const identifier = { type: "Identifier", name: "n" } as unknown as Node;
  expect(
    Interpreter.isPlain({ type: "TemplateLiteral", expressions: [identifier] } as unknown as Node),
  ).toBe(true);
  expect(Interpreter.keyNameOf({ type: "Literal", value: 1 } as unknown as Node)).toBe("1");
  expect(Interpreter.keyNameOf({ type: "TemplateLiteral" } as unknown as Node)).toBeUndefined();
});
