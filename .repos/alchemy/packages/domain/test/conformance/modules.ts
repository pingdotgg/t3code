// A file and the files it reads: every way a name is imported, exported and
// declared at the top of a file. `Modules.test.ts` writes these files, has
// the prover read an aggregate that uses each name, and has the real code run
// on the same inputs.

/** The files the aggregate imports from, by name. */
export const files: Readonly<Record<string, string>> = {
  "lib.ts": [
    `import * as Data from "effect/Data";`,
    `export const one = 1;`,
    `const hidden = 2;`,
    `export const viaHidden = hidden + 1;`,
    `export function double(n: number) { return n * 2; }`,
    `export const triple = (n: number) => n * 3;`,
    `function local(n: number) { return n + 1; }`,
    `export const usesLocal = (n: number) => local(n);`,
    `const five = 5, six = 6;`,
    `export { five, six as half };`,
    `export let counter = 7;`,
    `export var legacy = 8;`,
    `export const [first, second] = [11, 12];`,
    `export const { left, right: renamed } = { left: 13, right: 14 };`,
    `export class Fault extends Data.TaggedError("Fault")<{ readonly n: number }> {}`,
    `export class Point extends Data.Class<{ readonly x: number }> {}`,
    `import * as Schema from "effect/Schema";`,
    `import * as Domain from "@alchemy.run/domain";`,
    `export class Boxed extends Schema.Class<Boxed>("Boxed")({ n: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })), text: Schema.declare((u): u is string => typeof u === "string") }) {}`,
    `export class Pinged extends Domain.Event("Pinged", { n: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })) }) {}`,
    `export const Digit = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 9 }));`,
    `export class Noted extends Schema.Class<Noted>("Noted")({ n: Schema.Int, note: Schema.optional(Schema.String) }) {}`,
    `export class Remarked extends Domain.Event("Remarked", { n: Schema.Int, note: Schema.optional(Schema.String) }) {}`,
    `export type Alias = number;`,
    `export interface Shape { readonly n: number }`,
    `export enum Level { Low, High }`,
    `export namespace Space { export const inside = 21; }`,
    `export class Counter { constructor(readonly n: number) {} }`,
    `export default function byDefault(n: number) { return n - 1; }`,
    `export const { length: stamp } = new Intl.NumberFormat("en-US").format(1234);`,
    `export const { format: grouped } = new Intl.NumberFormat("en-US");`,
    `export const { format: formatted } = new Intl.NumberFormat("en-US");`,
    `export const { p: truth, q: whole, r: empty, s: absent } = Object.fromEntries([["p", true], ["q", 1n], ["r", null], ["s", undefined]]);`,
    `export let unset;`,
    `export namespace Inner { const hidden = 20; export const shown = hidden + 1; }`,
  ].join("\n"),
  "data.json": `{ "n": 3 }`,
  "value.ts": [`const value = 9;`, `export default value;`].join("\n"),
  "arrow.ts": `export default (n: number) => n + 10;`,
  "more.ts": [
    `export const four = 4;`,
    `export const plus = (n: number) => n + 4;`,
    `export * from "./deep.ts";`,
  ].join("\n"),
  "deep.ts": `export const deepest = 30;`,
  "deep2.ts": `export const deeper = 31;`,
  "barrel.ts": [
    `export { one as uno, double } from "./lib.ts";`,
    `export * from "./more.ts";`,
    `export * as packed from "./more.ts";`,
    `export * from "./deep2.ts";`,
    `export * from "node:path";`,
    `export { default as theDefault } from "./value.ts";`,
    `import { triple } from "./lib.ts";`,
    `export { triple };`,
    `export type { Alias } from "./lib.ts";`,
  ].join("\n"),
  "effects.ts": `export {};`,
  "loop-a.ts": [
    `import { fromB } from "./loop-b.ts";`,
    `export const fromA = (n: number) => n + 1;`,
    `export const round = (n: number) => fromB(n) * 2;`,
  ].join("\n"),
  "loop-b.ts": [
    `import { fromA } from "./loop-a.ts";`,
    `export const fromB = (n: number) => fromA(n) + 1;`,
  ].join("\n"),
};

/** What the aggregate's own file imports. */
export const imports: ReadonlyArray<string> = [
  `import { one, viaHidden, double, triple, usesLocal, five, half, counter, legacy } from "./lib.ts";`,
  `import { first, second, left, renamed, Fault, Point, Level, Space, Boxed, Pinged, Digit, Noted, Remarked } from "./lib.ts";`,
  `import { one as uno2 } from "./lib.ts";`,
  `import * as Lib from "./lib.ts";`,
  `import byDefault from "./lib.ts";`,
  `import theValue from "./value.ts";`,
  `import addTen from "./arrow.ts";`,
  `import byDefaultToo, { one as alongside } from "./lib.ts";`,
  `import type { Alias, Shape } from "./lib.ts";`,
  `import { type Alias as Alias2, six2 } from "./local.ts";`,
  `import "./effects.ts";`,
  `import { uno, double as barrelDouble, four, plus, deepest, packed, theDefault, triple as barrelTriple } from "./barrel.ts";`,
  `import * as Barrel from "./barrel.ts";`,
  `import { deeper } from "./barrel.ts";`,
  `import { Option as EffectOption } from "effect";`,
  `import { round } from "./loop-a.ts";`,
  `import { stamp, grouped, formatted, truth, whole, empty, absent, unset, Inner } from "./lib.ts";`,
  `import data from "./data.json" with { type: "json" };`,
  `import * as NodePath from "node:path";`,
  `import * as NodeOs from "os";`,
  `import vitestPackage from "vitest/package.json" with { type: "json" };`,
];

/** The aggregate's own top-level lines. */
export const own: ReadonlyArray<string> = [
  `const top = 40;`,
  `const { fromObject, nested: { inner } } = { fromObject: 41, nested: { inner: 42 } };`,
  `const [fromArray] = [43];`,
  `let changing = 44;`,
  `function ownFunction(n: number) { return n + top; }`,
  `const ownArrow = (n: number) => ownFunction(n) * 2;`,
  `const later = () => declaredBelow + 1;`,
  `const declaredBelow = 45;`,
  `class Mine extends Data.TaggedError("Mine")<{ readonly n: number }> {}`,
  `class Plain { constructor(readonly n: number) {} }`,
  `class Child extends Plain { static made = 0; static { Child.made = 1; } constructor() { super(1); } twice() { return this.n * 2; } }`,
  `class Bare extends Plain {}`,
  `const unreadable = new Intl.NumberFormat("en-US").format(1234);`,
  `const { length: unreadableLength } = new Intl.NumberFormat("en-US").format(1234);`,
  `enum OwnLevel { Low, High }`,
  `namespace OwnSpace { export const inside = 21; }`,
];

export interface Case {
  readonly name: string;
  readonly expression: string;
  /** What the report has to say, for a name the prover is not to read. */
  readonly unread?: RegExp;
  /** The handler dies on some inputs, as the real one does: the report says so. */
  readonly dies?: true;
}

const read = (name: string, expression: string): Case => ({ name, expression });
const dies = (name: string, expression: string): Case => ({ name, expression, dies: true });
const unread = (name: string, expression: string, reason: RegExp): Case => ({
  name,
  expression,
  unread: reason,
});

export const cases: ReadonlyArray<Case> = [
  read("NamedConst", `one + a`),
  read("ConstOfHidden", `viaHidden + a`),
  read("FunctionDeclared", `double(a)`),
  read("ArrowExported", `triple(a)`),
  read("FunctionUsingLocal", `usesLocal(a)`),
  read("ExportedByName", `five + a`),
  read("ExportedAsAnother", `half + a`),
  read("ExportedLet", `counter + a`),
  read("ExportedVar", `legacy + a`),
  read("ExportedArrayPattern", `first + second + a`),
  read("ExportedObjectPattern", `left + renamed + a`),
  read("ExportedErrorClass", `new Fault({ n: a }).n`),
  read("ExportedDataClass", `new Point({ x: a }).x`),
  read("ImportedAsAnother", `uno2 + a`),
  read("Namespace", `Lib.one + Lib.double(a)`),
  read("NamespaceDefault", `Lib.default(a)`),
  read("DefaultFunction", `byDefault(a)`),
  read("DefaultConst", `theValue + a`),
  read("DefaultArrow", `addTen(a)`),
  read("DefaultAndNames", `byDefaultToo(a) + alongside`),
  read("ImportedBesideAType", `six2 + a`),
  read("ReExportedAsAnother", `uno + a`),
  read("ReExported", `barrelDouble(a)`),
  read("ReExportedAfterImport", `barrelTriple(a)`),
  read("StarExport", `four + plus(a)`),
  read("StarOfAStar", `deepest + a`),
  read("StarAsNamespace", `packed.four + packed.plus(a)`),
  read("ReExportedDefault", `theDefault + a`),
  read("NamespaceOfBarrel", `Barrel.uno + Barrel.four + Barrel.packed.four + Barrel.deepest + a`),
  read("FilesThatImportEachOther", `round(a)`),
  read("OwnConst", `top + a`),
  read("OwnObjectPattern", `fromObject + inner + a`),
  read("OwnArrayPattern", `fromArray + a`),
  read("OwnLet", `changing + a`),
  read("OwnFunction", `ownFunction(a)`),
  read("OwnArrow", `ownArrow(a)`),
  read("OwnConstDeclaredBelow", `later() + a`),
  read("OwnErrorClass", `new Mine({ n: a }).n`),
  // An exported enum and namespace are the values the file's module holds.
  read("ExportedEnum", `Level.High + a`),
  read("ExportedNamespace", `Space.inside + a`),
  // An enum the file keeps to itself is read where it is declared.
  read("OwnEnum", `OwnLevel.High + a`),
  read("OwnNamespace", `OwnSpace.inside + a`),
  // A class the file keeps to itself is read from what it writes.
  read("OwnPlainClass", `new Plain(a).n`),
  read("OwnClassWithABody", `new Child().twice() + a + Child.made`),
  read("ExportedPlainClass", `new Lib.Counter(a).n`),
  // A name a file declares and does not export is not on its namespace.
  read("NotExported", `Lib.hidden === undefined ? a : -1`),
  // An export the prover does not read is the value the file's module holds.
  read("ExportedReadFromTheModule", `stamp + a`),
  read("ExportedKindsFromTheModule", `[truth, whole === 1n, empty, absent, a]`),
  read("ExportedLetWithNothing", `unset === undefined ? a : -1`),
  read("NamespaceWithAHiddenName", `Inner.shown + a`),
  // A function the module holds whose source is not a function the file writes is not read.
  unread(
    "CallsAFunctionOfTheModule",
    `grouped(1234).length + a`,
    /calls grouped, which is outside the code the prover reads/,
  ),
  unread("ImportedJson", `data.n + a`, /./),
  unread(
    "ImportedPackageJson",
    `vitestPackage.name.length + a`,
    /applies \+ to values the prover cannot do arithmetic on/,
  ),
  unread("ImportedBareBuiltin", `NodeOs.EOL.length + a`, /./),
  unread("ImportedNodeModule", `NodePath.basename("x/y") + a`, /./),
  read("StarAfterAStar", `deeper + a`),
  // A function of the module the test names opaque: what it gives is an input the real function decides.
  read("OpaqueFunctionOfTheModule", `Lib.formatted(1234) === "1,234" ? a : 0`),
  unread("ExportedDataClassFromANumber", `new Point(a).x`, /./),
  read("ExportedDataClassFromNothing", `new Point().x === undefined ? a : 0`),
  // A schema's class, and a schema's make, throw on a value that does not fit, as the real ones do.
  dies("ExportedSchemaClassThatDoesNotFit", `new Boxed({ n: 100, text: "1" }).n`),
  dies("ExportedEventThatDoesNotFit", `new Pinged({ n: 100 }).n`),
  dies("ExportedEventThatMayNotFit", `new Pinged({ n: a }).n`),
  dies("ExportedEventMadeThatMayNotFit", `Pinged.make({ n: a + 3 }).n`),
  dies("ExportedSchemaThatMayNotFit", `Digit.make(a)`),
  dies("ExportedSchemaMadeOfNothing", `Digit.make()`),
  // A field left out: the class throws where the field is required, and not where it may be left out.
  dies("ExportedSchemaClassMissingAField", `new Boxed({ text: "t" }).text`),
  dies("ExportedEventMissingAField", `new Pinged({}).n ?? a`),
  read("ExportedSchemaClassLeavingOutAnOptional", `new Noted({ n: a }).n`),
  read("ExportedEventLeavingOutAnOptional", `new Remarked({ n: a }).n`),
  read(
    "ExportedEventCaught",
    `(() => { try { return new Pinged({ n: a }).n; } catch (thrown) { return thrown instanceof Error ? -1 : -2; } })()`,
  ),
  read(
    "ExportedSchemaClassCaught",
    `(() => { try { return new Boxed({ n: a, text: "t" }).n; } catch { return -1; } })()`,
  ),
  read("ExportedSchemaCaught", `(() => { try { return Digit.make(a); } catch { return -1; } })()`),
  read("NamespaceAlias", `Lib.half + a`),
  read("NamespaceReExportedDefault", `Barrel.theDefault + a`),
  read("NamespaceDestructured", `Lib.renamed + Lib.first + a`),
  read("NamespaceEnum", `Lib.Level.High + a`),
  read("NamespaceExportReadFromTheModule", `Lib.stamp + a`),
  read("ImportedFromEffect", `EffectOption.getOrElse(EffectOption.some(a), () => 0)`),
  read("OwnEmptySubclass", `new Bare(a).n`),
  unread("OwnUnreadable", `unreadable.length + a`, /./),
  unread("OwnUnreadablePattern", `unreadableLength + a`, /./),
  read("NotExportedOfBarrel", `[Barrel.one, Barrel.hidden, Barrel.half].length + a`),
];

/** The aggregate's file: one command for each case, whose handler computes the case's expression. */
export const aggregate = (): string =>
  [
    "// @ts-nocheck",
    `import * as Domain from "@alchemy.run/domain";`,
    `import * as Data from "effect/Data";`,
    `import * as Schema from "effect/Schema";`,
    ...imports,
    ...own,
    `const Small = Schema.Int.check(Schema.isBetween({ minimum: -20, maximum: 20 }));`,
    `export class Done extends Domain.Event("Done", { result: Schema.Unknown }) {}`,
    ...cases.map(
      ({ name }) =>
        `export class ${name} extends Domain.Command("${name}", { input: { id: Schema.String, a: Small }, events: [Done] }) {}`,
    ),
    `export class Bench extends Domain.Aggregate("Bench", {`,
    `  id: Schema.String,`,
    `  state: Schema.Struct({ runs: Schema.Int }),`,
    `  initial: { runs: 0 },`,
    `  invariants: { NeverBelowZero: (bench) => bench.runs >= 0 },`,
    `  commands: [${cases.map(({ name }) => name).join(", ")}],`,
    `  keyOf: (command) => command.id,`,
    `  decide: {`,
    ...cases.map(
      ({ name, expression }) =>
        `    ${name}: (_bench, command) => { const a = command.a; return [new Done({ result: (${expression}) })]; },`,
    ),
    `  },`,
    `  evolve: { Done: (bench) => ({ runs: bench.runs + 1 }) },`,
    `}) {}`,
  ].join("\n");

/** Every file the test writes, by name. */
export const sources = (): Readonly<Record<string, string>> => ({
  ...files,
  "local.ts": [`export type Alias = number;`, `export const six2 = 6;`].join("\n"),
  "Bench.aggregate.ts": aggregate(),
});
