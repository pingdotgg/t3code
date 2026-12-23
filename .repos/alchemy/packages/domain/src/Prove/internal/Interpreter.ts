import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as SchemaAST from "effect/SchemaAST";
import * as Brands from "./Brands.ts";
import * as Compare from "./Compare.ts";
import { fromTruth, isQuotient, same, textual, truth } from "./Compare.ts";
import * as Judged from "./Judged.ts";
import * as Known from "./Known.ts";
import * as Library from "./Library.ts";
import * as Strings from "./Models/Strings.ts";
import * as Smt from "./Smt.ts";
import type { Loader, OpaqueFunction } from "./Source.ts";
import * as Symbolic from "./Symbolic.ts";
import * as Timeline from "./Timeline.ts";
import type { Brand, Env, Eval, Module, Node, Run, Scope, Site, V } from "./Value.ts";
import * as Value from "./Value.ts";

const KINDS = ["Event", "Rejection", "Command"] as const;

/** A domain class: an event, a rejection or a command. */
interface DomainClass {
  readonly kind: (typeof KINDS)[number];
  readonly tag: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

const isDomainClass = (u: unknown): u is DomainClass =>
  typeof u === "function" &&
  (KINDS as ReadonlyArray<unknown>).includes((u as { kind?: unknown }).kind) &&
  typeof (u as { tag?: unknown }).tag === "string";

/** A request context: a tag with the schema of what it provides. */
interface ContextTag {
  readonly key: string;
  readonly schema: unknown;
}

const isContextTag = (u: unknown): u is ContextTag =>
  typeof u === "function" &&
  typeof (u as { key?: unknown }).key === "string" &&
  Symbolic.typeOf((u as { schema?: unknown }).schema) !== undefined;

/** Whether a class is one of `effect/Data`'s or `effect/Schema`'s: its instances are their fields. */
export const extendsOneOf = (cls: unknown, bases: ReadonlyArray<unknown>): boolean => {
  if (typeof cls !== "function") return false;
  for (
    let parent: unknown = Object.getPrototypeOf(cls);
    typeof parent === "function";
    parent = Object.getPrototypeOf(parent)
  )
    if (bases.includes(parent)) return true;
  return false;
};

const isDataClass = (cls: unknown): boolean => extendsOneOf(cls, [Data.Class, Data.Error]);

/** Whether a class is an error: `yield*` on an instance fails with it. */
export const isError = (cls: unknown): boolean =>
  typeof cls === "function"
    ? extendsOneOf(cls, [Data.Error])
    : (cls as { readonly error?: unknown } | null)?.error === true;

const tags = new WeakMap<object, string | undefined>();

/** The `_tag` a class of `Data.TaggedError` or `Data.TaggedClass` gives its instances. */
export const tagOfClass = (cls: unknown): string | undefined => {
  if (typeof cls !== "function") return undefined;
  if (tags.has(cls)) return tags.get(cls);
  let tag: string | undefined;
  try {
    const made: unknown = Reflect.construct(cls, [{}]);
    const found = (made as { readonly _tag?: unknown } | null)?._tag;
    tag = typeof found === "string" ? found : undefined;
  } catch {
    tag = undefined;
  }
  tags.set(cls, tag);
  return tag;
};

const brands = new WeakMap<object, Brand>();

/** The brand of a data class's instances: one for each class, so two of them compare as one class. */
const dataBrand = (cls: unknown): Brand => {
  const known = brands.get(cls as object);
  if (known) return known;
  const made: Brand = { kind: "Data", cls };
  brands.set(cls as object, made);
  return made;
};

export const fromHost = (value: unknown, name: string): V =>
  typeof value === "number"
    ? Value.num(value)
    : typeof value === "string"
      ? Value.str(value)
      : typeof value === "boolean"
        ? Value.bool(value)
        : typeof value === "bigint"
          ? { _tag: "Big", value }
          : value === null
            ? Value.nil
            : value === undefined
              ? Value.undef
              : { _tag: "Host", value, name };

const child = (parent: Scope | undefined): Scope => ({ variables: new Map(), parent });

export interface Interpreter {
  /** The run the interpreter records choices and assumptions in. */
  readonly current: {
    run: Run;
    /**
     * Whether some inputs take the run's path and make a condition true.
     * Without it, both sides of every test are taken.
     */
    feasible?: (run: Run, condition: string) => Effect.Effect<boolean>;
  };
  /**
   * Take one side of a condition of the inputs. A side no inputs reach on
   * this path is not taken, and makes no path.
   */
  readonly branch: (condition: string) => Eval<boolean>;
  readonly evaluate: (node: Node, env: Env) => Eval<V>;
  readonly call: (fn: V, args: ReadonlyArray<V>, site: Site) => Eval<V>;
  /** The result of `yield*` on a value: an effect's result, or a request context's value. */
  readonly settle: (value: V, site: Site) => Eval<V>;
  readonly member: (value: V, key: string, site: Site) => Eval<V>;
  /** Whether a value is truthy on this path. A symbolic value splits the path. */
  readonly decide: (value: V, site: Site) => Eval<boolean>;
  /** The formula for "this value is truthy", without splitting the path. */
  readonly truth: (value: V, site: Site) => Eval<boolean | string>;
  readonly moduleEnv: (module: Module) => Env;
  /** A value used as an id: what an opaque function returned is the text it gives. */
  readonly id: (value: V) => V;
  /** What the interpreter reads, by name: the tests hold a case for each. */
  readonly surface: {
    readonly library: ReadonlyArray<string>;
    readonly strings: ReadonlyArray<string>;
    readonly arrays: ReadonlyArray<string>;
  };
  /** What a model explorer plugs in. */
  readonly hooks: Hooks;
}

export interface Hooks {
  /**
   * What `yield*` on a class gives, for the classes the caller knows: an
   * aggregate's client, a saga's, an external system's.
   */
  service: ((host: unknown, site: Site) => V | undefined) | undefined;
  /** What calling a function the prover does not read gives, for the functions the caller knows. */
  host: ((value: unknown, args: ReadonlyArray<V>, site: Site) => Eval<V> | undefined) | undefined;
  /** The request contexts provided around the code being run, by tag. */
  readonly provided: Map<unknown, V>;
  /**
   * The time the command being decided is handled at. It is what the clock
   * reads inside `decide`, and there is none anywhere else.
   */
  now: V | undefined;
  /** Models of library functions the caller adds, by `module:path`. */
  readonly models: Map<string, Library.Model>;
}

/** A value the prover knows, as the text JavaScript makes of it in a string. */
const shown = (v: V): string =>
  v._tag === "Null"
    ? "null"
    : v._tag === "Undef"
      ? "undefined"
      : String((v as { readonly value?: unknown }).value);

/** The syntax that only says what type an expression has. */
const WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

/** `pipe`, as a function: what it is given first is what the steps work on. */
const PIPES = new Set(["effect/pipe:", "effect/Function:pipe"]);

/** The operators that only compute: none tests its operand, and none can fail. */
const COMPUTES = new Set(["+", "-", "*", "===", "!==", "<", "<=", ">", ">="]);

/**
 * Whether an expression only computes a value: a literal, a name, a property
 * of one, and sums, products and comparisons of those. Evaluating it tests
 * nothing, calls nothing and writes nothing, so it may be evaluated on a path
 * the code would not evaluate it on.
 */
export const isPlain = (node: Node): boolean =>
  node.type === "Literal" ||
  node.type === "Identifier" ||
  (node.type === "TemplateLiteral" && (node.expressions as ReadonlyArray<Node>).every(isPlain)) ||
  (node.type === "UnaryExpression" &&
    ["-", "+", "!"].includes(node.operator) &&
    isPlain(node.argument)) ||
  (node.type === "BinaryExpression" &&
    COMPUTES.has(node.operator) &&
    isPlain(node.left) &&
    isPlain(node.right)) ||
  (node.type === "MemberExpression" && !node.computed && !node.optional && isPlain(node.object)) ||
  (WRAPPERS.has(node.type) && isPlain(node.expression));

/** What a chain of `?.` gives once a link of it is `null` or `undefined`: the rest of it is not run. */
const SHORT: V = { _tag: "Undef" };

/** What the code did with a value, where the value is what an opaque function returned. */
const inside = (what: string, ...values: ReadonlyArray<V | undefined>): string | undefined => {
  const applied = values.find((value) => value?._tag === "Applied");
  return applied?._tag === "Applied"
    ? `${what} what ${applied.name} returned, which the prover does not look inside: ${applied.name} ${applied.why}`
    : undefined;
};

/** The library functions that keep a value without looking at it: what they are given stays as it is. */
const PASSES: ReadonlySet<string> = new Set([
  "effect/Effect:succeed",
  "effect/Option:some",
  "effect/Result:succeed",
  "effect/Result:fail",
  "effect/Array:of",
  "effect/Array:make",
]);

/**
 * The functions of Node's the prover takes to give the same result for the
 * same arguments. It reads none of them, and a hash is not something a rule
 * should depend on the inside of.
 */
const PURE: ReadonlySet<string> = new Set([
  "node:crypto:createHash",
  "node:crypto:createHmac",
  "node:crypto:hash",
]);

/** Leaves the `switch` or the loop it is in. */
/**
 * The errors the language has: `new Error("no")`. One is what it says, its
 * `message` and its `name`. A stack and a cause are not read.
 */
/** A class the prover reads from its source: its body, where it was declared, and what it extends. */
interface Read {
  readonly name: string;
  readonly node: Node;
  readonly env: Env;
  readonly parent: V | undefined;
  /** What the class itself holds: `static` fields and methods. */
  readonly statics: Record<string, V>;
}
const classes = new WeakMap<object, Read>();
/** The classes whose bodies are being read: a `static` block may write what the class holds. */
const building = new WeakSet<object>();
/** A generator the code called: the function and what it was called with, to run when it is gone over. */
const generators = new WeakMap<
  object,
  { readonly fn: V & { readonly _tag: "Fn" }; readonly args: ReadonlyArray<V> }
>();
/** What stops a generator when the loop that goes over it is left: its `finally` runs, and no `catch` sees it. */
const LEFT: V = { _tag: "Opaque", what: "a loop that was left" };
const isLeft = (stop: Value.Stop): boolean => stop._tag === "Rejected" && stop.rejection === LEFT;

/** What a `Map` or a `Set` the code made holds, in the order it was put in. A set holds each item as its own key. */
interface Kept {
  readonly kind: "Map" | "Set";
  readonly entries: Array<readonly [V, V]>;
}
const kept = new WeakMap<object, Kept>();
/**
 * `new Uint8Array([1, 2])`: bytes the code writes, as the language holds them.
 * `new Uint8Array(buffer)` views the bytes of a buffer the library made.
 */
const bytesOf = ([given]: ReadonlyArray<V>, at: Site): Eval<V> => {
  if (given?._tag === "Host" && given.name === "ArrayBuffer")
    return Effect.succeed({
      _tag: "Host",
      value: new Uint8Array(given.value as ArrayBuffer),
      name: "bytes",
    });
  const real = given ? Known.real(given) : { value: 0 };
  return real && (typeof real.value === "number" || Array.isArray(real.value))
    ? Effect.sync((): V => ({
        _tag: "Host",
        value: new Uint8Array(real.value as ArrayLike<number>),
        name: "bytes",
      }))
    : Effect.fail(Value.notTranslated(at, "makes bytes of values the prover cannot see"));
};
/** `Uint8Array(...)` with no `new` throws, as the language's does. */
const BYTES: V = {
  _tag: "Native",
  name: "Uint8Array",
  call: (_, at) => Effect.fail(Value.notTranslated(at, "calls Uint8Array without new")),
};
/** `Map` and `Set`, which `new` makes one of. */
const KEEPERS: ReadonlyMap<string, V> = new Map(
  (["Map", "Set"] as const).map((name) => [
    name,
    {
      _tag: "Native",
      name,
      call: (_, at) => Effect.fail(Value.notTranslated(at, `calls ${name} without new`)),
    } satisfies V,
  ]),
);
/** The class each object the code made with `new` is an instance of. */
const instances = new WeakMap<object, V>();
/** What an object answers with when a property is read or written: a getter, a setter. */
const accessors = new WeakMap<object, Record<string, { get?: V; set?: V }>>();
/** The name a class body or a property gives: `#count` for a private one. */
export const keyNameOf = (key: Node): string | undefined =>
  key.type === "PrivateIdentifier"
    ? `#${key.name}`
    : key.type === "Identifier"
      ? key.name
      : key.type === "Literal"
        ? String(key.value)
        : undefined;

/** The class each error the code made was made with: `thrown instanceof TypeError`. */
const errorNames = new WeakMap<object, string>();
const ERRORS: ReadonlyMap<string, V> = new Map(
  ["Error", "TypeError", "RangeError"].map((name) => [
    name,
    {
      _tag: "Native",
      name,
      call: ([message]) =>
        Effect.sync(() => {
          const error = Value.obj({ name: Value.str(name), message: message ?? Value.str("") });
          errorNames.set(error, name);
          return error;
        }),
    } satisfies V,
  ]),
);
const ERROR_CLASSES: ReadonlySet<V> = new Set(ERRORS.values());

/** What the language gives every file by name, read through the models of the library. */
const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(
  "Math Object String Number Boolean Array JSON".split(" "),
);
const GLOBAL_FUNCTIONS: ReadonlySet<string> = new Set(
  "parseInt parseFloat structuredClone Symbol".split(" "),
);
/** A name of the language itself, where no file gives it another meaning. */
const globalOf = (name: string): V | undefined =>
  name === "undefined"
    ? Value.undef
    : name === "Infinity" || name === "NaN"
      ? Value.num(name === "NaN" ? Number.NaN : Number.POSITIVE_INFINITY)
      : GLOBAL_OBJECTS.has(name)
        ? { _tag: "Lib", module: name, path: [] }
        : GLOBAL_FUNCTIONS.has(name)
          ? { _tag: "Lib", module: "global", path: [name] }
          : name === "globalThis"
            ? { _tag: "Lib", module: "globalThis", path: [] }
            : name === "Uint8Array"
              ? BYTES
              : (ERRORS.get(name) ?? KEEPERS.get(name));

const BREAK: V = { _tag: "Opaque", what: "break" };
/** `break outer` and `continue outer`: one value for each label, to find the statement it names. */
const labelled = new Map<string, V>();
const toLabel = (kind: "break" | "continue", label: string): V => {
  const key = `${kind} ${label}`;
  const known = labelled.get(key);
  if (known) return known;
  const made: V = { _tag: "Opaque", what: key };
  labelled.set(key, made);
  return made;
};
/** How deep one function may call another before the prover stops: one that calls itself with no end is not read. */
const MAX_DEPTH = 500;
/** A service of `effect/Context`: a key under which the code around provides a value. */
const isService = (
  value: unknown,
): value is { readonly key: string; readonly defaultValue?: unknown } =>
  (typeof value === "function" || (typeof value === "object" && value !== null)) &&
  typeof (value as { readonly key?: unknown }).key === "string";
const isIterable = (value: unknown): value is Iterable<unknown> =>
  typeof value === "object" && value !== null && Symbol.iterator in value;
/** A number, text, a boolean or a bigint the code writes. */
const primitive = (v: V): { readonly value: number | string | boolean | bigint } | undefined =>
  v._tag === "Num" || v._tag === "Str" || v._tag === "Bool" || v._tag === "Big"
    ? { value: v.value }
    : undefined;
/** `==`, as the language has it between two values that are not objects. */
const loosely = (a: unknown, b: unknown): boolean => a == b;
/** The operators of the bits of a whole number. */
const BITS: ReadonlySet<string> = new Set(["&", "|", "^", "<<", ">>", ">>>"]);
/** The highest power a number an input holds is raised to, as that many multiplications. */
const MAX_POWER = 16;
/** Goes on to the next turn of the loop it is in. */
const CONTINUE: V = { _tag: "Opaque", what: "continue" };

/** The most turns a loop takes before the prover stops reading it. */
const MAX_TURNS = 10_000;
/** How many times a loop may go round where an input decides whether it does: a bound on the input ends it sooner. */
const MAX_DECIDED = 64;

/** What `typeof` gives, for the values it is known of. */
const kindOf = (v: V): string | undefined => {
  switch (v._tag) {
    case "Num":
      return "number";
    case "Big":
      return "bigint";
    case "Str":
      return "string";
    case "Bool":
      return "boolean";
    case "Undef":
      return "undefined";
    case "Null":
    case "Obj":
    case "Arr":
    case "List":
    case "Time":
    case "Stream":
      return "object";
    case "Fn":
    case "Native":
      return "function";
    case "Term":
      return v.big
        ? "bigint"
        : v.term.sort === "String"
          ? "string"
          : v.term.sort === "Bool"
            ? "boolean"
            : "number";
    // An effect is an object of the library's, a function only when it is called to make one.
    case "Effect":
      return "object";
    // What the library made is what it is.
    case "Host":
      return typeof v.value;
    case "Lib": {
      // A function of a pure module is the one the runtime loads.
      const host: unknown = v.host ?? Known.hostOf(v.module, v.path);
      return host === undefined ? undefined : typeof host;
    }
    default:
      return undefined;
  }
};

/**
 * Runs the TypeScript of `decide`, `evolve` and the invariants on symbolic
 * values. It follows calls into the code the model is written in, uses a
 * model for each library function it knows, and stops with `NotTranslated`
 * at anything else.
 */
export const make = (given: Loader, run: Run): Interpreter => {
  // Reading a file takes no time of the handler's, and no other fiber of it runs meanwhile.
  const loader: Loader = {
    ...given,
    load: (file) => Timeline.outside(given.load(file)),
    resolve: (from, specifier) => Timeline.outside(given.resolve(from, specifier)),
    runtime: (from, specifier) => Timeline.outside(given.runtime(from, specifier)),
  };
  const current: Interpreter["current"] = { run };

  /** How many calls of the code the library is running at once, one inside another. */
  let runningAtOnce = 0;
  const branch: Interpreter["branch"] = (condition) =>
    Effect.suspend(() => {
      const run = current.run;
      const known = run.sideOf(condition);
      if (known !== undefined) return Effect.succeed(known);
      const feasible = current.feasible;
      // Code the library runs at once cannot wait for the solver: both sides are taken, and
      // a side no inputs reach is found when its path is checked.
      if (!feasible || runningAtOnce > 0) return Effect.succeed(run.branch(condition));
      return feasible(run, condition).pipe(
        Effect.flatMap((holds) =>
          holds ? feasible(run, Smt.not(condition)) : Effect.succeed(undefined),
        ),
        // It can hold and it can fail: two paths. Otherwise the one side that can occur.
        Effect.map((fails) =>
          run.branch(condition, fails === undefined ? false : fails ? undefined : true),
        ),
        // Asking the solver takes no time of the handler's.
        Timeline.outside,
      );
    });
  /** The services the code has read, by key: what a context of the library finds by its key. */
  const services = new Map<string, unknown>();
  const hooks: Hooks = {
    service: undefined,
    host: undefined,
    provided: new Map(),
    now: undefined,
    models: new Map(),
  };
  const tops = new Map<string, Map<string, V>>();
  const roots = new Map<Module, Env>();
  /**
   * The calls being run, innermost last. `0` stands for a file's own
   * constants, which belong to no call.
   */
  const frames: Array<number> = [];
  let calls = 0;
  /** The call that made each array and object the code wrote. */
  const makers = new WeakMap<object, number>();

  /** An array or object the code wrote, remembered as the running call's. */
  const made = <A extends V>(value: A): A => {
    const frame = frames[frames.length - 1];
    if (frame !== undefined && frame !== 0) makers.set(value, frame);
    return value;
  };

  /**
   * Whether the code may change a value in place: it wrote the value itself,
   * in a call that has not returned. Anything else was given to it, and code
   * that changes what it is given is not a function of its inputs.
   */
  const mine = (value: V): boolean => {
    const frame = makers.get(value);
    return frame !== undefined && frames.includes(frame);
  };

  /** What an opaque function returned, as the text it is: an input the real function decides. */
  const textOf = (applied: V & { readonly _tag: "Applied" }): V => ({
    _tag: "Term",
    term: current.run.observe(applied, "as text", "String", (value) =>
      typeof value === "string" ? value : undefined,
    ),
  });

  /**
   * What an opaque function returned, next to a value the solver has: the
   * result is taken to be of the same kind, text next to text and a number
   * next to a number. A result of another kind is equal to nothing, which is
   * one of the values the input can take.
   */
  const alike = (value: V, other: V): V => {
    if (value._tag !== "Applied") return value;
    if (textual(other)) return textOf(value);
    if (other._tag === "Bool" || (other._tag === "Term" && other.term.sort === "Bool"))
      return {
        _tag: "Term",
        term: current.run.observe(value, "as a boolean", "Bool", (real) =>
          typeof real === "boolean" ? real : undefined,
        ),
      };
    // A number, which may be any: nothing says the function gives a whole one.
    return Value.isBig(other) || !Compare.numeric(other)
      ? value
      : {
          _tag: "Term",
          term: current.run.observe(value, "as a number", "Real", (real) =>
            typeof real === "number" && Number.isFinite(real) ? real : undefined,
          ),
        };
  };

  /** `a === b`, where either may be what an opaque function returned. */
  const sameAs = (a: V, b: V): Compare.Known => same(alike(a, b), alike(b, a));

  /** What an opaque function returned, as the `Option` it is: a `Some` of what it holds, or nothing. */
  const optionOf = (applied: V & { readonly _tag: "Applied" }): Eval<V> => {
    const some = current.run.observe(applied, "is a Some", "Bool", (value) =>
      Option.isOption(value) ? Option.isSome(value) : undefined,
    );
    return branch(some.text).pipe(
      Effect.map((is) =>
        is
          ? Value.some(
              Value.derived(applied, "the value of", (value) =>
                Option.isOption(value) && Option.isSome(value) ? value.value : undefined,
              ),
            )
          : Value.none,
      ),
    );
  };

  /**
   * What an opaque function returned, as the list it is: a number of items
   * the run chooses, each a value the prover does not look inside. A list
   * longer than `MAX_ITEMS` is not tried, and the run says so.
   */
  const listOf = (applied: V & { readonly _tag: "Applied" }): V => {
    const run = current.run;
    const key = `list ${applied.key}`;
    const known = run.lists.get(key);
    if (known) return known;
    const length = run.observe(applied, "has a number of items", "Int", (value) =>
      Array.isArray(value) ? value.length : undefined,
    );
    run.bounds.set(`what ${applied.name} returned`, Symbolic.MAX_ITEMS);
    const count = run.choose(Symbolic.MAX_ITEMS + 1);
    run.assume(`(= ${length.text} ${count})`);
    const list: V = {
      _tag: "Arr",
      items: Array.from({ length: count }, (_, index) =>
        Value.derived(applied, `item ${index} of`, (value) => {
          // An item is read of a result whose length was read, which only an array has.
          /* v8 ignore if -- @preserve */
          if (!Array.isArray(value)) return undefined;
          return (value as ReadonlyArray<unknown>)[index];
        }),
      ),
    };
    run.lists.set(key, list);
    return list;
  };

  /**
   * What a library function is given, where it was given what an opaque
   * function returned and has no reading of that: the result as what the
   * function works on, an `Option` for `effect/Option` and a list for
   * `effect/Array`. `undefined` when there is nothing to take another way.
   */
  const reshaped = (fn: V, args: ReadonlyArray<V>): Eval<ReadonlyArray<V>> | undefined => {
    // `retaken` asks this only of a library function or a native one, given an opaque result first.
    const [first, ...rest] = args;
    const self = first as V & { readonly _tag: "Applied" };
    const family =
      fn._tag === "Lib"
        ? fn.module.replace(/^effect\//, "")
        : (fn as V & { readonly _tag: "Native" }).name.slice(
            0,
            Math.max(0, (fn as V & { readonly _tag: "Native" }).name.indexOf(".")),
          );
    return family === "Option"
      ? optionOf(self).pipe(Effect.map((option) => [option, ...rest]))
      : family === "Array"
        ? Effect.succeed([listOf(self), ...rest])
        : undefined;
  };

  /** A list with its items, and an object with every field chosen, on this path. */
  const forced = (value: V): V =>
    value._tag === "List"
      ? Symbolic.force(value, current.run)
      : Symbolic.settle(value, current.run);

  const moduleEnv = (module: Module): Env => {
    const known = roots.get(module);
    if (known) return known;
    const env: Env = { scope: child(undefined), module };
    roots.set(module, env);
    return env;
  };

  const fail = (site: Site, reason: string) => Effect.fail(Value.notTranslated(site, reason));

  /**
   * Stop at code that reaches outside what the prover reads. A function that
   * does is not taken to be pure, so it never stands as an opaque one.
   */
  const reaches = (site: Site, reason: string) =>
    Effect.fail(Value.notTranslated(site, reason, true));

  const loadAt = (file: string, site: Site): Eval<Module> =>
    loader
      .load(file)
      .pipe(Effect.mapError((error) => Value.notTranslated(site, error.message, true)));

  /** A function a file exports, with the real one: what a call gives where the body is not read. */
  const exported = (value: V, module: Module, name: string): V => {
    const real = module.exports[name];
    return value._tag === "Fn" && typeof real === "function"
      ? {
          ...value,
          real: { name, call: real as (...args: ReadonlyArray<unknown>) => unknown },
        }
      : value;
  };

  /** A top-level name of a module: a declaration, an import, or a runtime export. */
  // Every name the code reads that no scope holds comes here: one it found before is given at once.
  const top = (module: Module, name: string, site: Site): Eval<V | undefined> => {
    const known = tops.get(module.path)?.get(name);
    if (known) return Effect.succeed(known);
    return resolveTop(module, name, site).pipe(
      Effect.map((resolved) => {
        if (!resolved) return resolved;
        const names = tops.get(module.path) ?? new Map<string, V>();
        names.set(name, resolved);
        tops.set(module.path, names);
        return resolved;
      }),
    );
  };

  const resolveTop: (module: Module, name: string, site: Site) => Eval<V | undefined> =
    Effect.fnUntraced(function* (module: Module, name: string, site: Site) {
      const declaration = module.declarations.get(name);
      // A function the caller named as opaque is not read, wherever it is written.
      const given =
        declaration && name in module.exports
          ? loader.opaque(module.exports[name], name)
          : undefined;
      if (given) return named(given);
      if (declaration?._tag === "Const") {
        if (!declaration.init) return Value.undef;
        // A constant the prover cannot build from its source, such as a schema, is the value Node loaded.
        frames.push(0);
        return yield* evaluate(declaration.init, moduleEnv(module)).pipe(
          Effect.ensuring(Effect.sync(() => void frames.pop())),
          Effect.map((made) =>
            made._tag === "Opaque" && name in module.exports
              ? fromHost(module.exports[name], name)
              : exported(made, module, name),
          ),
          Effect.catchTag("NotTranslated", (error) =>
            name in module.exports
              ? Effect.succeed(fromHost(module.exports[name], name))
              : Effect.fail(error),
          ),
        );
      }
      if (declaration?._tag === "Pattern") {
        // `const { a } = made`: what the pattern gives the name, of what the file made.
        frames.push(0);
        const env = moduleEnv(module);
        const bound = child(env.scope);
        return yield* evaluate(declaration.init, env).pipe(
          Effect.flatMap((made) =>
            bind(declaration.pattern, made, bound, { ...env, scope: bound }),
          ),
          Effect.ensuring(Effect.sync(() => void frames.pop())),
          // The pattern binds every name it declares.
          Effect.map(() => bound.variables.get(name)!),
          Effect.catchTag("NotTranslated", (error) =>
            name in module.exports
              ? Effect.succeed(fromHost(module.exports[name], name))
              : Effect.fail(error),
          ),
        );
      }
      if (declaration?._tag === "Enum") return yield* enumOf(declaration.node, moduleEnv(module));
      if (declaration?._tag === "Space") return yield* spaceOf(declaration.node, moduleEnv(module));
      if (declaration?._tag === "Function") {
        return exported(
          { _tag: "Fn", node: declaration.node, env: moduleEnv(module), effectful: false },
          module,
          name,
        );
      }
      if (declaration?._tag === "Class") {
        const node = declaration.node;
        // A class of the library or of the domain a file exports is the one the runtime made.
        const host: unknown = name in module.exports ? module.exports[name] : undefined;
        if (host !== undefined && (node.superClass || typeof host !== "function"))
          return fromHost(host, name);
        // A class a file keeps to itself is read where it only extends one of `effect/Data`'s.
        const body: ReadonlyArray<Node> = node.body.body;
        if (node.superClass && body.length === 0) {
          const base = yield* evaluate(node.superClass, moduleEnv(module));
          const made = library.subclass(base, name);
          if (made) return made;
        }
        // Any other class is read from what the file writes: its fields, its constructor, its methods.
        return yield* classOf(node, moduleEnv(module), name);
      }
      const imported = module.imports.get(name);
      if (imported) {
        // A package the prover has no models for is read like the model's own files.
        const read =
          module.resolved.has(imported.specifier) || library.known(imported.specifier)
            ? undefined
            : yield* loader.resolve(module, imported.specifier).pipe(
                Effect.flatMap((file) =>
                  file === undefined ? Effect.succeed(undefined) : loader.load(file),
                ),
                Effect.catchTag("LoadError", () => Effect.succeed(undefined)),
              );
        const file = module.resolved.get(imported.specifier) ?? read?.path;
        if (file === undefined) {
          const namespace = yield* loader.runtime(module, imported.specifier);
          const host = imported.imported === "*" ? namespace : namespace?.[imported.imported];
          const given = loader.opaque(host, imported.imported);
          if (given) return named(given);
          const at = host === undefined ? {} : { host };
          // A package: `import { Effect } from "effect"` is the module `effect/Effect`.
          return imported.imported === "*"
            ? ({ _tag: "Lib", module: imported.specifier, path: [], ...at } as V)
            : imported.specifier === "effect"
              ? ({ _tag: "Lib", module: `effect/${imported.imported}`, path: [], ...at } as V)
              : ({
                  _tag: "Lib",
                  module: imported.specifier,
                  path: [imported.imported],
                  ...at,
                } as V);
        }
        const other = yield* loadAt(file, site);
        if (imported.imported === "*") return { _tag: "Namespace", module: other } as V;
        const found = yield* top(other, imported.imported, site);
        if (found) return found;
        // The runtime refuses to load a file that imports a name its file does not export.
        /* v8 ignore if -- @preserve */
        if (!(imported.imported in other.exports))
          return yield* reaches(site, `${name} is not exported by ${file}`);
        return fromHost(other.exports[imported.imported], imported.imported);
      }
      for (const specifier of module.stars) {
        const file = module.resolved.get(specifier);
        // Every file a file exports all of is one the loader found.
        /* v8 ignore if -- @preserve */
        if (file === undefined) continue;
        const found = yield* top(yield* loadAt(file, site), name, site);
        if (found) return found;
      }
      return undefined;
    });

  /** A call of a function the prover does not read: a value it does not look inside. */
  const applied = (fn: OpaqueFunction, args: ReadonlyArray<V>, why: string): V => {
    loader.assume(fn.name);
    return Value.applied(fn.name, fn.call, args, why);
  };

  /** A function the caller named as opaque. */
  const named = (fn: OpaqueFunction): V => ({
    _tag: "Native",
    name: fn.name,
    call: (args) => Effect.succeed(applied(fn, args, "is opaque")),
  });

  const lookup: (name: string, env: Env, site: Site) => Eval<V> = Effect.fnUntraced(function* (
    name: string,
    env: Env,
    site: Site,
  ) {
    for (let scope: Scope | undefined = env.scope; scope; scope = scope.parent) {
      const local = scope.variables.get(name);
      if (local) return local;
    }
    const found = yield* top(env.module, name, site);
    if (found) return found;
    const global = globalOf(name);
    if (global) return global;
    if (name === "BigInt")
      return {
        _tag: "Native",
        name,
        call: ([value], at) =>
          value?._tag === "Big" || (value?._tag === "Term" && value.big)
            ? Effect.succeed(value)
            : value?._tag === "Num" && Number.isInteger(value.value)
              ? Effect.succeed<V>({ _tag: "Big", value: BigInt(value.value) })
              : value?._tag === "Term" && value.term.sort === "Int"
                ? Effect.succeed<V>({ _tag: "Term", term: value.term, big: true })
                : fail(at, "calls BigInt on a value the prover cannot see as a whole number"),
      } as V;
    return yield* reaches(site, `refers to ${name}, which the prover cannot find`);
  });

  /** A function of the code, run to its end where it stands: the library called it and waits for no one. */
  /** `value instanceof cls`, as the language has it, of a value and a class the prover can see. */
  const instanceOf = (left: V, right: V, site: Site): Eval<V> =>
    Effect.gen(function* () {
      const value = forced(left);
      if (value._tag === "Opaque" || value._tag === "Applied" || value._tag === "Pending")
        return yield* fail(
          site,
          inside("uses instanceof on", value) ?? "uses instanceof on a value it cannot see",
        );
      // An array of the language, whatever name the file gives `Array`.
      if (right._tag === "Lib" && right.module === "Array" && right.path.length === 0)
        return Value.bool(value._tag === "Arr");
      if (classes.has(right)) return Value.bool(isInstance(value, right));
      if (right._tag === "Native" && ERROR_CLASSES.has(right)) {
        const named = value._tag === "Obj" ? errorNames.get(value) : undefined;
        return Value.bool(named !== undefined && (right.name === "Error" || right.name === named));
      }
      if (right._tag === "Host" && typeof right.value === "function") {
        const cls: unknown =
          value._tag === "Obj" && value.brand && "cls" in value.brand ? value.brand.cls : undefined;
        return Value.bool(
          typeof cls === "function" &&
            (cls === right.value ||
              Object.prototype.isPrototypeOf.call(right.value.prototype, cls.prototype)),
        );
      }
      return yield* fail(site, "uses instanceof with a class the prover cannot see");
    });

  const ranAtOnce = (fn: V, args: ReadonlyArray<V>, site: Site): V => {
    runningAtOnce++;
    try {
      const exit = Effect.runSyncExit(call(fn, args, site));
      if (exit._tag === "Success") return exit.value;
      throw new Known.NotAtOnce();
    } finally {
      runningAtOnce--;
    }
  };

  const library = Library.make({
    current,
    branch: (condition) => branch(condition),
    provided: hooks.provided,
    now: () => hooks.now,
    extra: hooks.models,
    call: (fn, args, site) => call(fn, args, site),
    settle: (value, site) => settle(value, site),
    decide: (value, site) => decide(value, site),
    truth: (value, site) => truthOf(value, site),
    arithmetic: (operator, a, b, site) => arithmetic(operator, a, b, site),
    member: (value, key, site) => member(value, key, site),
    kind: (value) => kindOf(value),
    equal: (a, b, site) => {
      const equal = sameAs(a, b);
      return equal === undefined
        ? fail(site, inside("compares", a, b) ?? "compares values the prover does not model")
        : Effect.succeed(fromTruth(equal));
    },
    force: (value) => forced(value),
    fresh: (value) => made(value),
    atOnce: (fn, args, site) => ranAtOnce(fn, args, site),
    instanceOf: (value, cls, site) => instanceOf(value, cls, site),
    setOf: (items) => {
      const self = made<V>({ _tag: "Obj", fields: {} });
      kept.set(self, { kind: "Set", entries: items.map((item): [V, V] => [item, item]) });
      return self;
    },
    keptOf: (value) => kept.get(value),
    services,
    stepper: (value) => stepper(value),
    array: (name, items, fn, initial, site) => arrayMethods[name]!(items, fn, initial, site),
  });

  /**
   * A generator the code called, gone over one value at a time as an iterator's
   * `next` gives them: its body runs up to the next `yield` each time, and no
   * further. One that is not gone over to its end is left where it stands.
   */
  const stepper = (value: V): (() => Eval<Library.Step>) | undefined => {
    const generator = generators.get(value);
    if (!generator) return undefined;
    let channels:
      | {
          readonly asks: Queue.Queue<void>;
          readonly gives: Queue.Queue<Exit.Exit<Library.Step, Value.Stop>>;
        }
      | undefined;
    let ended = false;
    const start = Effect.gen(function* () {
      const asks = yield* Queue.unbounded<void>();
      const gives = yield* Queue.unbounded<Exit.Exit<Library.Step, Value.Stop>>();
      const sink: V = {
        _tag: "Native",
        name: "yield",
        call: ([given]) =>
          // `yield` with nothing yields `undefined`, which the interpreter gives as a value.
          Queue.offer(gives, Exit.succeed({ done: false, value: given! })).pipe(
            Effect.andThen(Queue.take(asks)),
            Effect.as(Value.undef),
          ),
      };
      yield* Queue.take(asks).pipe(
        Effect.andThen(invoke(yielding(generator.fn, sink), generator.args)),
        Effect.exit,
        Effect.flatMap((exit) => {
          ended = true;
          return Queue.offer(
            gives,
            Exit.isSuccess(exit)
              ? Exit.succeed({ done: true, value: exit.value })
              : Exit.failCause(exit.cause),
          );
        }),
        Effect.forkDetach,
      );
      return { asks, gives };
    });
    return () =>
      Effect.suspend(() => {
        // The library steps an iterator until it is done, and no further: this keeps it done if it did.
        /* v8 ignore if -- @preserve */
        if (ended) return Effect.succeed<Library.Step>({ done: true, value: Value.undef });
        return Effect.gen(function* () {
          channels ??= yield* start;
          yield* Queue.offer(channels.asks, undefined);
          const exit = yield* Queue.take(channels.gives);
          return yield* exit;
        });
      });
  };

  /** The array methods that take a function. The items are known; what the function gives may not be. */
  const arrayMethods: Record<
    string,
    (items: ReadonlyArray<V>, fn: V, initial: V | undefined, at: Site) => Eval<V>
  > = {
    find: Effect.fnUntraced(function* (items, fn, _initial, at) {
      for (const item of items) if (yield* decide(yield* call(fn, [item], at), at)) return item;
      return Value.undef;
    }),
    filter: Effect.fnUntraced(function* (items, fn, _initial, at) {
      const kept: Array<V> = [];
      for (const [index, item] of items.entries())
        if (yield* decide(yield* call(fn, [item, Value.num(index)], at), at)) kept.push(item);
      return { _tag: "Arr", items: kept } as V;
    }),
    map: Effect.fnUntraced(function* (items, fn, _initial, at) {
      const made: Array<V> = [];
      for (const [index, item] of items.entries())
        made.push(yield* call(fn, [item, Value.num(index)], at));
      return { _tag: "Arr", items: made } as V;
    }),
    flatMap: Effect.fnUntraced(function* (items, fn, _initial, at) {
      const made: Array<V> = [];
      for (const [index, item] of items.entries()) {
        const given = yield* call(fn, [item, Value.num(index)], at);
        if (given._tag === "Arr") made.push(...given.items);
        else made.push(given);
      }
      return { _tag: "Arr", items: made } as V;
    }),
    // `every` and `some` give one formula over all the items, so a rule over a list does not split the path.
    every: Effect.fnUntraced(function* (items, fn, _initial, at) {
      const parts: Array<string> = [];
      for (const [index, item] of items.entries()) {
        const t = yield* truthOf(yield* call(fn, [item, Value.num(index)], at), at);
        if (t === false || t === "false") return Value.bool(false);
        if (t !== true && t !== "true") parts.push(t);
      }
      return fromTruth(
        parts.length === 0 ? true : parts.length === 1 ? parts[0]! : `(and ${parts.join(" ")})`,
      );
    }),
    some: Effect.fnUntraced(function* (items, fn, _initial, at) {
      const parts: Array<string> = [];
      for (const [index, item] of items.entries()) {
        const t = yield* truthOf(yield* call(fn, [item, Value.num(index)], at), at);
        if (t === true || t === "true") return Value.bool(true);
        if (t !== false && t !== "false") parts.push(t);
      }
      return fromTruth(
        parts.length === 0 ? false : parts.length === 1 ? parts[0]! : `(or ${parts.join(" ")})`,
      );
    }),
    findIndex: Effect.fnUntraced(function* (items, fn, _initial, at) {
      for (const [index, item] of items.entries())
        if (yield* decide(yield* call(fn, [item, Value.num(index)], at), at))
          return Value.num(index);
      return Value.num(-1);
    }),
    findLast: Effect.fnUntraced(function* (items, fn, _initial, at) {
      for (let index = items.length - 1; index >= 0; index--)
        if (yield* decide(yield* call(fn, [items[index]!, Value.num(index)], at), at))
          return items[index]!;
      return Value.undef;
    }),
    findLastIndex: Effect.fnUntraced(function* (items, fn, _initial, at) {
      for (let index = items.length - 1; index >= 0; index--)
        if (yield* decide(yield* call(fn, [items[index]!, Value.num(index)], at), at))
          return Value.num(index);
      return Value.num(-1);
    }),
    forEach: Effect.fnUntraced(function* (items, fn, _initial, at) {
      for (const [index, item] of [...items].entries())
        yield* call(fn, [item, Value.num(index)], at);
      return Value.undef;
    }),
    reduceRight: Effect.fnUntraced(function* (items, fn, initial, at) {
      if (items.length === 0 && initial === undefined)
        return yield* fail(at, "reduces an empty array with no first value");
      let from = items.length - 1;
      let total = initial ?? items[from--]!;
      for (let index = from; index >= 0; index--)
        total = yield* call(fn, [total, items[index]!, Value.num(index)], at);
      return total;
    }),
    reduce: Effect.fnUntraced(function* (items, fn, initial, at) {
      if (initial === undefined && items.length === 0)
        return yield* fail(at, "reduces an empty array with no first value");
      let total = initial ?? items[0]!;
      for (const [index, item] of items.entries()) {
        if (initial === undefined && index === 0) continue;
        total = yield* call(fn, [total, item, Value.num(index)], at);
      }
      return total;
    }),
  };

  /** The array methods that take values. */
  /** A method that changes an array where it stands: only an array the code made itself. */
  const changing = (
    self: V & { readonly _tag: "Arr" },
    at: Site,
    change: (items: Array<V>) => Eval<V>,
  ): Eval<V> =>
    mine(self)
      ? change(self.items as Array<V>)
      : reaches(
          at,
          "changes a value it was given: the prover reads code that changes only what it wrote itself",
        );

  const arrayOwn: Record<
    string,
    (self: V & { readonly _tag: "Arr" }, args: ReadonlyArray<V>, at: Site) => Eval<V>
  > = {
    includes: (self, [wanted], at) => {
      const parts: Array<string> = [];
      for (const item of self.items) {
        const equal = sameAs(item, wanted ?? Value.undef);
        if (equal === undefined)
          return fail(
            at,
            inside("looks for", item, wanted) ?? "looks for a value the prover does not model",
          );
        if (equal === true) return Effect.succeed(Value.bool(true));
        if (equal !== false) parts.push(equal);
      }
      return Effect.succeed(
        fromTruth(
          parts.length === 0 ? false : parts.length === 1 ? parts[0]! : `(or ${parts.join(" ")})`,
        ),
      );
    },
    concat: (self, args, at) => {
      const items = [...self.items];
      for (const argument of args.map(forced)) {
        if (argument._tag === "Arr") items.push(...argument.items);
        else if (argument._tag === "Opaque") return fail(at, `joins ${argument.what} to an array`);
        else items.push(argument);
      }
      return Effect.succeed(made<V>({ _tag: "Arr", items }));
    },
    slice: (self, [from, to], at) =>
      (from === undefined || from._tag === "Num" || from._tag === "Undef") &&
      (to === undefined || to._tag === "Num" || to._tag === "Undef")
        ? Effect.succeed(
            made<V>({
              _tag: "Arr",
              items: self.items.slice(
                from?._tag === "Num" ? from.value : undefined,
                to?._tag === "Num" ? to.value : undefined,
              ),
            }),
          )
        : fail(at, "slices an array at a place the prover cannot see"),
    at: (self, [index], at) =>
      index?._tag === "Num"
        ? Effect.succeed(self.items.at(index.value) ?? Value.undef)
        : index?._tag === "Term" && index.term.sort === "Int" && index.big !== true
          ? placed(self.items, index.term.text, true)
          : fail(at, "reads an array at a place the prover cannot see"),
    entries: (self) =>
      Effect.succeed<V>({
        _tag: "Arr",
        items: self.items.map((item, index): V => ({
          _tag: "Arr",
          items: [Value.num(index), item],
        })),
      }),
    keys: (self) =>
      Effect.succeed<V>({ _tag: "Arr", items: self.items.map((_, index) => Value.num(index)) }),
    values: (self) => Effect.succeed<V>({ _tag: "Arr", items: [...self.items] }),
    join: Effect.fnUntraced(function* (self, [separator], at) {
      let out: V = Value.str("");
      for (const [index, item] of self.items.entries()) {
        if (index > 0)
          out = yield* arithmetic(
            "+",
            out,
            separator && separator._tag !== "Undef" ? separator : Value.str(","),
            at,
          );
        // An item that is nothing is written as nothing.
        if (item._tag !== "Null" && item._tag !== "Undef")
          out = yield* arithmetic("+", out, item, at);
      }
      return out;
    }),
    indexOf: Effect.fnUntraced(function* (self, [wanted], at) {
      for (const [index, item] of self.items.entries()) {
        const equal = sameAs(item, wanted ?? Value.undef);
        if (equal === undefined)
          return yield* fail(
            at,
            inside("looks for", item, wanted) ?? "looks for a value the prover does not model",
          );
        if (typeof equal === "boolean" ? equal : yield* branch(equal)) return Value.num(index);
      }
      return Value.num(-1);
    }),
    flat: (self, [depth], at) =>
      depth === undefined || depth._tag === "Undef" || (depth._tag === "Num" && depth.value === 1)
        ? Effect.succeed(
            made<V>({
              _tag: "Arr",
              items: self.items.flatMap((item) => {
                const inner = forced(item);
                return inner._tag === "Arr" ? inner.items : [item];
              }),
            }),
          )
        : fail(at, "flattens an array to a depth the prover does not read"),
    toReversed: (self) =>
      Effect.succeed(made<V>({ _tag: "Arr", items: [...self.items].reverse() })),
    // In the order the function gives: with none, the items have to be text the code writes.
    toSorted: (self, [compare], at) =>
      compare && compare._tag !== "Undef"
        ? library.call({ _tag: "Lib", module: "effect/Array", path: ["sort"] }, [self, compare], at)
        : self.items.every((item) => primitive(item) !== undefined)
          ? // With no function, the language orders items by their text: `10` comes before `9`.
            Effect.succeed(
              made<V>({
                _tag: "Arr",
                items: [...self.items].sort((a, b) => {
                  const [x, y] = [String(primitive(a)?.value), String(primitive(b)?.value)];
                  return x === y ? 0 : x < y ? -1 : 1;
                }),
              }),
            )
          : fail(at, "sorts items by their text, which the prover does not translate"),
    lastIndexOf: Effect.fnUntraced(function* (self, [wanted], at) {
      for (let index = self.items.length - 1; index >= 0; index--) {
        const item = self.items[index]!;
        const equal = sameAs(item, wanted ?? Value.undef);
        if (equal === undefined)
          return yield* fail(
            at,
            inside("looks for", item, wanted) ?? "looks for a value the prover does not model",
          );
        if (typeof equal === "boolean" ? equal : yield* branch(equal)) return Value.num(index);
      }
      return Value.num(-1);
    }),
    with: (self, [index, value], at) => {
      const size = self.items.length;
      const place =
        index?._tag === "Num" && Number.isInteger(index.value)
          ? index.value < 0
            ? index.value + size
            : index.value
          : undefined;
      if (place === undefined) return fail(at, "puts an item at a place the prover cannot see");
      // A place the array does not have: the language throws.
      return place < 0 || place >= size
        ? Effect.fail(
            new Value.Rejected({
              rejection: Value.obj({
                name: Value.str("RangeError"),
                message: Value.str("Invalid index : " + String(place < 0 ? place - size : place)),
              }),
              defect: true,
            }),
          )
        : Effect.succeed(
            made<V>({
              _tag: "Arr",
              items: self.items.map((item, at_) => (at_ === place ? (value ?? Value.undef) : item)),
            }),
          );
    },
    push: (self, args, at) => {
      if (!mine(self)) return reaches(at, "pushes onto an array it was given, which changes it");
      (self.items as Array<V>).push(...args);
      return Effect.succeed(Value.num(self.items.length));
    },
    // The other methods that change an array where it stands, for one the code made itself.
    pop: (self, _, at) => changing(self, at, (items) => Effect.succeed(items.pop() ?? Value.undef)),
    shift: (self, _, at) =>
      changing(self, at, (items) => Effect.succeed(items.shift() ?? Value.undef)),
    unshift: (self, args, at) =>
      changing(self, at, (items) => Effect.succeed(Value.num(items.unshift(...args)))),
    reverse: (self, _, at) =>
      changing(self, at, (items) => {
        items.reverse();
        return Effect.succeed<V>(self);
      }),
    fill: (self, [value, from, to], at) =>
      changing(self, at, (items) => {
        const place = (v: V | undefined): number | undefined | null =>
          v === undefined || v._tag === "Undef" ? undefined : v._tag === "Num" ? v.value : null;
        const [start, end] = [place(from), place(to)];
        if (start === null || end === null)
          return fail(at, "fills an array between places the prover cannot see");
        items.fill(value ?? Value.undef, start, end);
        return Effect.succeed<V>(self);
      }),
    splice: (self, [from, count, ...added], at) =>
      changing(self, at, (items) => {
        if (from?._tag !== "Num" || (count !== undefined && count._tag !== "Num"))
          return fail(at, "splices an array at a place the prover cannot see");
        const removed =
          count === undefined
            ? items.splice(from.value)
            : items.splice(from.value, count.value, ...added);
        return Effect.succeed(made<V>({ _tag: "Arr", items: removed }));
      }),
    sort: (self, [compare], at) =>
      changing(self, at, (items) =>
        Effect.map(arrayOwn.toSorted!(self, [compare ?? Value.undef], at), (sorted) => {
          // What is sorted is an array.
          const next = (sorted as V & { readonly _tag: "Arr" }).items;
          items.splice(0, items.length, ...next);
          return self as V;
        }),
      ),
  };

  /** `value.pipe(f, g)`: each function applied to what the one before gave. */
  const piping = (value: V): V => ({
    _tag: "Native",
    name: "pipe",
    call: Effect.fnUntraced(function* (steps: ReadonlyArray<V>, at: Site) {
      let piped: V = value;
      for (const step of steps) piped = yield* call(step, [piped], at);
      return piped;
    }),
  });

  /** The class a function was already bound in, kept when it is bound again. */
  const thisOfFn = (fn: V & { readonly _tag: "Fn" }): V | undefined => thisOf(fn.env, "~class");

  /** A generator function, with what each `yield` in its body hands its value to. */
  const yielding = (fn: V & { readonly _tag: "Fn" }, sink: V): V & { readonly _tag: "Fn" } => {
    const scope = child(fn.env.scope);
    scope.variables.set("~yield", sink);
    return { ...fn, env: { ...fn.env, scope } };
  };

  /** What a `yield` hands its value to, where the code being read is a generator that is gone over. */
  const sinkOf = (env: Env): V | undefined => {
    const sink = thisOf(env, "~yield");
    return sink && sink._tag !== "Undef" ? sink : undefined;
  };

  /**
   * Go over a generator: its body is run, and each value it yields is given
   * to `each` where the body stands. `each` says whether to go on. When it
   * says no, the generator is left where it stands, as a loop that is broken
   * out of leaves one: its `finally` runs.
   */
  const through: (
    generator: { readonly fn: V & { readonly _tag: "Fn" }; readonly args: ReadonlyArray<V> },
    each: (value: V) => Eval<boolean>,
  ) => Eval<void> = Effect.fnUntraced(function* (generator, each) {
    const sink: V = {
      _tag: "Native",
      name: "yield",
      call: ([value]) =>
        Effect.flatMap(each(value!), (goesOn) =>
          goesOn
            ? Effect.succeed(Value.undef)
            : Effect.fail(new Value.Rejected({ rejection: LEFT, defect: true, yielded: true })),
        ),
    };
    yield* invoke(yielding(generator.fn, sink), generator.args).pipe(
      Effect.catchIf(isLeft, () => Effect.succeed(Value.undef)),
    );
  });

  /** A function with `this` bound to the value it was read from. */
  const bound = (fn: V, self: V, cls?: V): V => {
    if (fn._tag !== "Fn" || fn.node.type === "ArrowFunctionExpression") return fn;
    const scope = child(fn.env.scope);
    scope.variables.set("this", self);
    if (cls) scope.variables.set("~class", cls);
    return { ...fn, env: { ...fn.env, scope } };
  };

  const membersOf = (read: Read): ReadonlyArray<Node> => read.node.body.body as ReadonlyArray<Node>;

  /** The method, getter or setter a class gives under a name, in the class or one it extends. */
  const methodOf = (
    cls: V | undefined,
    key: string,
    kind: "method" | "get" | "set",
    isStatic = false,
  ): { readonly fn: V; readonly cls: V } | undefined => {
    for (let at = cls; at;) {
      const read = classes.get(at);
      if (!read) return undefined;
      const found = membersOf(read).find(
        (each) =>
          each.type === "MethodDefinition" &&
          each.kind === kind &&
          Boolean(each.static) === isStatic &&
          !each.computed &&
          keyNameOf(each.key) === key,
      );
      if (found)
        return { fn: { _tag: "Fn", node: found.value, env: read.env, effectful: false }, cls: at };
      at = read.parent;
    }
    return undefined;
  };

  /** `this`, where the code being read has one. */
  const thisOf = (env: Env, name = "this"): V | undefined => {
    for (let scope: Scope | undefined = env.scope; scope; scope = scope.parent) {
      const found = scope.variables.get(name);
      if (found) return found;
    }
    return undefined;
  };

  /** The fields a class body gives each instance, set where the language sets them. */
  const fieldsOf: (cls: V, read: Read, self: V & { readonly _tag: "Obj" }) => Eval<void> =
    Effect.fnUntraced(function* (cls: V, read: Read, self: V & { readonly _tag: "Obj" }) {
      const scope = child(read.env.scope);
      scope.variables.set("this", self);
      scope.variables.set("~class", cls);
      for (const each of membersOf(read)) {
        if (each.type !== "PropertyDefinition" || each.static || each.declare) continue;
        const key = each.computed ? undefined : keyNameOf(each.key);
        if (key === undefined)
          return yield* fail(
            { module: read.env.module, node: each },
            "declares a field under a name the prover cannot see",
          );
        (self.fields as Record<string, V>)[key] = each.value
          ? yield* evaluate(each.value, { ...read.env, scope })
          : Value.undef;
      }
    });

  /** What `new` does to the object it makes: the fields and the constructor of the class, and of the ones it extends. */
  const initialise: (
    cls: V,
    self: V & { readonly _tag: "Obj" },
    args: ReadonlyArray<V>,
    site: Site,
  ) => Eval<void> = Effect.fnUntraced(function* (
    cls: V,
    self: V & { readonly _tag: "Obj" },
    args: ReadonlyArray<V>,
    site: Site,
  ) {
    // A class is made only of a class the prover read, and so is what it extends.
    const read = classes.get(cls);
    /* v8 ignore if -- @preserve */
    if (!read) return yield* fail(site, "extends a class the prover cannot read");
    const constructor = membersOf(read).find(
      (each) => each.type === "MethodDefinition" && each.kind === "constructor",
    );
    if (!read.parent) yield* fieldsOf(cls, read, self);
    if (!constructor) {
      // With no constructor of its own, a class that extends another is made as that one is.
      if (read.parent) {
        yield* initialise(read.parent, self, args, site);
        yield* fieldsOf(cls, read, self);
      }
      return;
    }
    const scope = child(read.env.scope);
    scope.variables.set("this", self);
    scope.variables.set("~class", cls);
    // `super(...)`: the class it extends makes the object first, and then this one's fields are set.
    const parent = read.parent;
    if (parent)
      scope.variables.set("~super", {
        _tag: "Native",
        name: "super",
        call: (given, at) =>
          Effect.as(
            Effect.andThen(initialise(parent, self, given, at), fieldsOf(cls, read, self)),
            Value.undef,
          ),
      });
    yield* invoke(
      { _tag: "Fn", node: constructor.value, env: { ...read.env, scope }, effectful: false },
      args,
    );
  });

  /** A class read from its source: `new` makes an object of it. */
  const classOf: (node: Node, env: Env, name: string) => Eval<V> = Effect.fnUntraced(function* (
    node: Node,
    env: Env,
    name: string,
  ) {
    const site: Site = { module: env.module, node };
    const parent = node.superClass ? yield* evaluate(node.superClass, env) : undefined;
    if (parent && !classes.has(parent))
      return yield* fail(site, `${name} extends a class the prover does not read the body of`);
    const statics: Record<string, V> = {};
    const cls: V = made<V>({
      _tag: "Native",
      name,
      call: (_, at) => fail(at, `calls the class ${name} without new`),
    });
    building.add(cls);
    const read: Read = { name, node, env, parent, statics };
    classes.set(cls, read);
    const scope = child(env.scope);
    scope.variables.set("this", cls);
    scope.variables.set("~class", cls);
    // A class can name itself in its own body.
    scope.variables.set(name, cls);
    for (const each of membersOf(read)) {
      if (each.type === "StaticBlock") {
        yield* execute(each.body, { ...env, scope: child(scope) });
        continue;
      }
      if (each.type !== "PropertyDefinition" || !each.static) continue;
      const key = each.computed ? undefined : keyNameOf(each.key);
      if (key === undefined)
        return yield* fail(site, "declares a field under a name the prover cannot see");
      statics[key] = each.value ? yield* evaluate(each.value, { ...env, scope }) : Value.undef;
    }
    building.delete(cls);
    return cls;
  });

  /** Whether an object was made by a class, or by one that extends it. */
  const isInstance = (value: V, cls: V): boolean => {
    for (let at = instances.get(value); at; at = classes.get(at)?.parent)
      if (at === cls) return true;
    return false;
  };

  /**
   * `enum Kind { Good, Gift = 5, Last }`: an object of its members. One with
   * no value is one more than the member before it, and a member that is a
   * number is found by it too: `Kind[5]`.
   */
  const enumOf: (node: Node, env: Env) => Eval<V> = Effect.fnUntraced(function* (
    node: Node,
    env: Env,
  ) {
    const site: Site = { module: env.module, node };
    const members = node.body.members as ReadonlyArray<Node>;
    const scope = child(env.scope);
    const fields: Record<string, V> = {};
    let next: number | undefined = 0;
    for (const member of members) {
      const name: string =
        member.id.type === "Identifier" ? member.id.name : String(member.id.value);
      // TypeScript refuses a member with no value after one that is not a number.
      /* v8 ignore if -- @preserve */
      if (!member.initializer && next === undefined)
        return yield* fail(
          site,
          "declares an enum member with no value after one that is not a number",
        );
      const value: V = member.initializer
        ? yield* evaluate(member.initializer, { ...env, scope })
        : Value.num(next!);
      next = value._tag === "Num" ? value.value + 1 : undefined;
      fields[name] = value;
      if (value._tag === "Num") fields[String(value.value)] = Value.str(name);
      scope.variables.set(name, value);
    }
    return Value.obj(fields);
  });

  /** The name a namespace declares: `Outer` of `namespace Outer.Inner`. */
  const spaceName = (id: Node): string =>
    id.type === "TSQualifiedName" ? spaceName(id.left) : (id.name as string);

  /** `namespace Space { export const n = 1 }`: its statements are run, and it is an object of what it exports. */
  const spaceOf: (node: Node, env: Env) => Eval<V> = Effect.fnUntraced(function* (
    node: Node,
    env: Env,
  ) {
    const site: Site = { module: env.module, node };
    const body = node.body.body as ReadonlyArray<Node>;
    const scope = child(env.scope);
    const inner: Env = { ...env, scope };
    const fields: Record<string, V> = {};
    for (const statement of body) {
      const exported = statement.type === "ExportNamedDeclaration" && statement.declaration;
      const declared: Node = exported ? statement.declaration : statement;
      // TypeScript allows nothing but an exported declaration in a namespace.
      /* v8 ignore if -- @preserve */
      if (statement.type.startsWith("Export") && !exported)
        return yield* fail(site, "exports from a namespace in a way the prover does not read");
      const before = new Set(scope.variables.keys());
      yield* execute([declared], inner);
      if (exported)
        for (const [name, value] of scope.variables) if (!before.has(name)) fields[name] = value;
    }
    // `namespace Outer.Inner { ... }` is `Outer`, holding `Inner`, which holds what the body exports.
    let made = Value.obj(fields);
    for (let id: Node = node.id; id.type === "TSQualifiedName"; id = id.left)
      made = Value.obj({ [id.right.name]: made });
    return made;
  });

  /** A regular expression the code writes: what it is asked of text the code writes. */
  const patternMember = (pattern: RegExp, key: string): V | undefined => {
    const asked = (name: string, ask: (text: string) => V): V => ({
      _tag: "Native",
      name,
      call: ([text], at) =>
        text?._tag === "Str"
          ? Effect.sync(() => ask(text.value))
          : fail(at, `runs a regular expression's ${name} on text an input holds`),
    });
    if (key === "test") return asked("test", (text) => Value.bool(pattern.test(text)));
    if (key === "exec")
      return asked("exec", (text) => {
        const found = pattern.exec(text);
        return found
          ? {
              _tag: "Arr",
              items: found.map((part) => (part === undefined ? Value.undef : Value.str(part))),
            }
          : Value.nil;
      });
    if (key === "source") return Value.str(pattern.source);
    if (key === "flags") return Value.str(pattern.flags);
    if (key === "global") return Value.bool(pattern.global);
    if (key === "lastIndex") return Value.num(pattern.lastIndex);
    return undefined;
  };

  // ---- `Map` and `Set`: kept in the order things were put in, found by `===`.

  /** Where a key is among the ones held, on this path: `-1` where it is not. */
  const found: (held: Kept, key: V, site: Site) => Eval<number> = Effect.fnUntraced(function* (
    held: Kept,
    key: V,
    site: Site,
  ) {
    for (const [index, [each]] of held.entries.entries()) {
      const equal = sameAs(each, key);
      if (equal === undefined)
        return yield* fail(
          site,
          inside("looks for", each, key) ?? "looks for a key the prover does not model",
        );
      if (typeof equal === "boolean" ? equal : yield* branch(equal)) return index;
    }
    return -1;
  });

  const keptMember = (self: V, held: Kept, key: string): V | undefined => {
    const method = (name: string, run: (args: ReadonlyArray<V>, at: Site) => Eval<V>): V => ({
      _tag: "Native",
      name: `${held.kind}.${name}`,
      call: run,
    });
    /** Changing one: only the code that made it may. */
    const changing = (name: string, run: (args: ReadonlyArray<V>, at: Site) => Eval<V>): V =>
      method(name, (args, at) =>
        mine(self)
          ? run(args, at)
          : reaches(
              at,
              "changes a value it was given: the prover reads code that changes only what it wrote itself",
            ),
      );
    const list = (items: ReadonlyArray<V>): V => made<V>({ _tag: "Arr", items });
    switch (key) {
      case "size":
        return Value.num(held.entries.length);
      case "has":
        return method("has", ([wanted], at) =>
          Effect.map(found(held, wanted ?? Value.undef, at), (index) => Value.bool(index >= 0)),
        );
      case "get":
        return held.kind === "Map"
          ? method("get", ([wanted], at) =>
              Effect.map(found(held, wanted ?? Value.undef, at), (index) =>
                index < 0 ? Value.undef : held.entries[index]![1],
              ),
            )
          : undefined;
      case "set":
        return held.kind === "Map"
          ? changing("set", ([k, v], at) =>
              Effect.map(found(held, k ?? Value.undef, at), (index) => {
                if (index < 0) held.entries.push([k ?? Value.undef, v ?? Value.undef]);
                else held.entries[index] = [held.entries[index]![0], v ?? Value.undef];
                return self;
              }),
            )
          : undefined;
      case "add":
        return held.kind === "Set"
          ? changing("add", ([item], at) =>
              Effect.map(found(held, item ?? Value.undef, at), (index) => {
                if (index < 0) held.entries.push([item ?? Value.undef, item ?? Value.undef]);
                return self;
              }),
            )
          : undefined;
      case "delete":
        return changing("delete", ([wanted], at) =>
          Effect.map(found(held, wanted ?? Value.undef, at), (index) => {
            if (index >= 0) held.entries.splice(index, 1);
            return Value.bool(index >= 0);
          }),
        );
      case "clear":
        return changing("clear", () =>
          Effect.sync(() => {
            held.entries.length = 0;
            return Value.undef;
          }),
        );
      case "keys":
        return method("keys", () => Effect.succeed(list(held.entries.map(([k]) => k))));
      case "values":
        return method("values", () => Effect.succeed(list(held.entries.map(([, v]) => v))));
      case "entries":
        return method("entries", () =>
          Effect.succeed(list(held.entries.map(([k, v]) => list([k, v])))),
        );
      case "forEach":
        return method("forEach", ([fn], at) =>
          Effect.gen(function* () {
            // The entries there are when it starts: one added on the way is not gone over.
            for (const [k, v] of held.entries.slice())
              yield* call(fn ?? Value.undef, [v, k, self], at);
            return Value.undef;
          }),
        );
      default:
        return undefined;
    }
  };

  /** `new Map(entries)` and `new Set(items)`. */
  const keeping: (kind: "Map" | "Set", given: V | undefined, site: Site) => Eval<V> =
    Effect.fnUntraced(function* (kind: "Map" | "Set", given: V | undefined, site: Site) {
      const self = made<V>({ _tag: "Obj", fields: {} });
      const held: Kept = { kind, entries: [] };
      kept.set(self, held);
      if (given === undefined || given._tag === "Undef" || given._tag === "Null") return self;
      const items = yield* iterate(given, site);
      if (!items) return yield* fail(site, `makes a ${kind} of something that is not a list`);
      for (const item of items) {
        const entry = kind === "Map" ? forced(item) : undefined;
        if (kind === "Map" && entry?._tag !== "Arr")
          return yield* fail(site, "makes a Map of something that is not a list of pairs");
        const [k, v] =
          entry?._tag === "Arr"
            ? [entry.items[0] ?? Value.undef, entry.items[1] ?? Value.undef]
            : [item, item];
        const index = yield* found(held, k, site);
        if (index < 0) held.entries.push([k, v]);
        else held.entries[index] = [held.entries[index]![0], v];
      }
      return self;
    });

  /** `n.toString()` and `n.toFixed(2)`: a number as text. */
  const numberMember = (value: V, key: string): V | undefined =>
    key === "toString"
      ? {
          _tag: "Native",
          name: "toString",
          call: ([radix], at) =>
            radix === undefined || radix._tag === "Undef"
              ? arithmetic("+", Value.str(""), value, at)
              : value._tag === "Num" && radix._tag === "Num"
                ? Effect.succeed(Value.str(value.value.toString(radix.value)))
                : fail(at, "writes a number an input holds in another base"),
        }
      : key === "toFixed"
        ? {
            _tag: "Native",
            name: "toFixed",
            call: ([digits], at) =>
              value._tag === "Num" && (digits === undefined || digits._tag === "Num")
                ? Effect.succeed(Value.str(value.value.toFixed(digits?.value)))
                : fail(at, "calls toFixed on a number an input holds, which it rounds"),
          }
        : undefined;

  /** `items[n]`, for a place an input decides: one of the places the array has, or nothing. */
  const placed: (items: ReadonlyArray<V>, place: string, wraps: boolean) => Eval<V> =
    Effect.fnUntraced(function* (items: ReadonlyArray<V>, place: string, wraps: boolean) {
      for (const [index, item] of items.entries()) {
        if (yield* branch(`(= ${place} ${index})`)) return item;
        // `items.at(-1)`: from the end.
        if (wraps && (yield* branch(`(= ${place} (- ${items.length - index}))`))) return item;
      }
      return Value.undef;
    });

  const member: Interpreter["member"] = Effect.fnUntraced(function* (
    value: V,
    key: string,
    site: Site,
  ) {
    switch (value._tag) {
      case "Obj": {
        const waiting = library.waitMember(value, key, site);
        if (waiting) return waiting;
        // A duration, a decimal, a hash set and a hash map are read through their modules, never by what they are made of.
        if (value.brand && Brands.SEALED.has(value.brand.kind) && key !== "pipe")
          return yield* fail(site, `reads .${key} of a ${value.brand.kind}`);
        // An error's message and stack are the runtime's, not fields the code gave it.
        if (
          value.brand?.kind === "Data" &&
          !Object.hasOwn(value.fields, key) &&
          ["message", "stack", "name", "cause"].includes(key)
        )
          return yield* fail(site, `reads .${key} of an error, which the prover does not model`);
        // `option.pipe(Option.map(f))`: each function applied to what the one before gave.
        if (
          key === "pipe" &&
          value.brand &&
          Brands.PIPED.has(value.brand.kind) &&
          !value.fields.pipe
        )
          return piping(value);
        // A layer and a context are put together with `pipe`.
        if (key === "pipe" && (value.fields["~layer"] || value.fields["~context"]))
          return piping(value);
        const keeper = kept.get(value);
        if (keeper)
          return (
            keptMember(value, keeper, key) ??
            (yield* fail(
              site,
              `reads .${key} of a ${keeper.kind}, which the prover has no model for`,
            ))
          );
        const held = value.fields[key];
        if (held === undefined) {
          // A getter of the object, and a method or a getter of its class.
          const getter = accessors.get(value)?.[key]?.get;
          if (getter) return yield* call(bound(getter, value), [], site);
          const cls = instances.get(value);
          const got = methodOf(cls, key, "get");
          if (got) return yield* call(bound(got.fn, value, got.cls), [], site);
          const method = methodOf(cls, key, "method");
          if (method) return bound(method.fn, value, method.cls);
        }
        // A method an object was written with is called on the object: `this` is it.
        if (held?._tag === "Fn" && !value.brand) return bound(held, value, thisOfFn(held));
        // A field the run has yet to choose is chosen now: this one, and no other.
        return (
          (held?._tag === "Pending" ? Symbolic.resolve(held, current.run) : held) ?? Value.undef
        );
      }
      case "Native": {
        // What a class itself holds: a `static` field, method or getter, its own or one it extends.
        for (let at: V | undefined = classes.has(value) ? value : undefined; at;) {
          const read: Read = classes.get(at)!;
          if (Object.hasOwn(read.statics, key)) return read.statics[key]!;
          at = read.parent;
        }
        const got = methodOf(value, key, "get", true);
        if (got) return yield* call(bound(got.fn, value, got.cls), [], site);
        const method = methodOf(value, key, "method", true);
        if (method) return bound(method.fn, value, method.cls);
        if (key === "pipe" && library.piped(value)) return piping(value);
        return yield* fail(site, `reads .${key} of a function`);
      }
      case "List":
        // The first and the last part of a split string are known, however many parts there are.
        if (value.split && key === "0") return value.split.first;
        if (value.split && key === "at") {
          const { first, last } = value.split;
          return {
            _tag: "Native",
            name: "at",
            call: Effect.fnUntraced(function* (args: ReadonlyArray<V>, at: Site) {
              const index = args[0];
              if (index === undefined || (index._tag === "Num" && index.value === 0)) return first;
              if (index._tag === "Num" && index.value === -1 && last) return last;
              return yield* call(yield* member(forced(value), "at", at), args, at);
            }),
          };
        }
        return yield* member(forced(value), key, site);
      case "Arr":
        if (key === "length") return Value.num(value.items.length);
        if (Object.hasOwn(arrayOwn, key)) {
          const method = arrayOwn[key]!;
          return {
            _tag: "Native",
            name: key,
            call: (args: ReadonlyArray<V>, at: Site) => method(value, args, at),
          };
        }
        if (Object.hasOwn(arrayMethods, key)) {
          const method = arrayMethods[key]!;
          return {
            _tag: "Native",
            name: key,
            call: Effect.fnUntraced(function* (args: ReadonlyArray<V>, at: Site) {
              const fn = args[0];
              if (!fn) return yield* fail(at, `calls ${key} without a function`);
              return yield* method(value.items, fn, args[1], at);
            }),
          };
        }
        // A place the array does not have, such as `-1` or `1.5`, holds nothing.
        return /^\d+$/.test(key)
          ? (value.items[Number(key)] ?? Value.undef)
          : /^-?\d+(\.\d+)?$/.test(key)
            ? Value.undef
            : yield* fail(site, `reads .${key} of an array`);
      case "Str":
        if (/^\d+$/.test(key))
          return value.value[Number(key)] === undefined
            ? Value.undef
            : Value.str(value.value[Number(key)]!);
        return key === "length"
          ? Value.num(value.value.length)
          : (library.stringMember(value, key) ?? (yield* fail(site, `reads .${key} of a string`)));
      case "Num":
      case "Big":
        return numberMember(value, key) ?? (yield* fail(site, `reads .${key} of a ${value._tag}`));
      case "Term":
        if (value.term.sort === "Int" || value.term.sort === "Real") {
          const method = numberMember(value, key);
          if (method) return method;
        }
        // `text[0]`: the letter at a place, or nothing past the end.
        if (value.term.sort === "String" && /^\d+$/.test(key)) {
          // Text has `at`.
          const at = library.stringMember(value, "at")!;
          return yield* call(at, [Value.num(Number(key))], site);
        }
        return value.term.sort === "String" && key === "length"
          ? Value.term("Int", `(str.len ${value.term.text})`)
          : ((value.term.sort === "String" ? library.stringMember(value, key) : undefined) ??
              (yield* fail(site, `reads .${key} of a ${value.term.sort.toLowerCase()}`)));
      case "Optic":
        return (
          library.opticMember(value, key) ??
          (yield* fail(site, `uses an optic's .${key}, which the prover has no model for`))
        );
      case "Lib": {
        // `globalThis.String`: the name, as a file that gives it no other meaning reads it.
        if (value.module === "globalThis" && value.path.length === 0) {
          const global = globalOf(key);
          if (global) return global;
          return yield* fail(site, `reads globalThis.${key}, which the prover has no model for`);
        }
        const { host, ...lib } = value;
        const held =
          (typeof host === "object" || typeof host === "function") && host !== null
            ? (host as Readonly<Record<string, unknown>>)[key]
            : undefined;
        const next: V & { readonly _tag: "Lib" } = {
          ...lib,
          path: [...value.path, key],
          ...(held === undefined ? {} : { host: held }),
        };
        return library.valueOf(next, site) ?? next;
      }
      case "Namespace": {
        // A namespace has what its file exports, and nothing else the file declares.
        if (!(key in value.module.exports)) return Value.undef;
        const found = yield* top(value.module, key, site);
        return found ?? fromHost(value.module.exports[key], key);
      }
      case "Host": {
        if (isService(value.value)) services.set(value.value.key, value.value);
        const pattern = Strings.patternOf(value);
        const asked = pattern ? patternMember(pattern, key) : undefined;
        if (asked) return asked;
        // `Rate.pipe(Effect.map(f))`: a service, given to each function in turn.
        if (key === "pipe" && isService(value.value)) return piping(value);
        // `Started.make(fields)`: the event, as `new Started(fields)` builds it.
        if (key === "make" && isDomainClass(value.value))
          return {
            _tag: "Native",
            name: `${value.name}.make`,
            call: (args: ReadonlyArray<V>, at: Site) => construct(value, args, at),
          };
        // `Receipt.make(fields)`, for a class of `effect/Schema`: the instance `new` makes.
        if (key === "make" && isDataClass(value.value))
          return {
            _tag: "Native",
            name: `${value.name}.make`,
            call: (args: ReadonlyArray<V>, at: Site) => constructData(value, args, at),
          };
        // `AccountId.make(text)`: the text, when the schema allows it.
        if (key === "make" && Symbolic.typeOf(value.value) !== undefined) {
          const ast = Symbolic.typeOf(value.value)!;
          return {
            _tag: "Native",
            name: `${value.name}.make`,
            call: ([made = Value.undef]) => Effect.as(refuses([[made, ast]]), made),
          };
        }
        return (
          library.unionMember(value.value, key, value.name) ??
          fromHost((value.value as Record<string, unknown>)[key], `${value.name}.${key}`)
        );
      }
      case "Time":
      case "Effect":
      case "Stream":
        // `effect.pipe(f, g)`: each function applied to what the one before gave.
        if (key === "pipe") return piping(value);
        return yield* fail(
          site,
          `reads .${key} of ${value._tag === "Time" ? "a time" : value._tag === "Effect" ? "an effect" : "a stream"}`,
        );
      case "Opaque":
        return yield* fail(site, `reads .${key} of ${value.what}, which the prover does not model`);
      case "Applied":
        // `result.pipe(Option.map(f))`: each function applied to what the one before gave.
        if (key === "pipe") return piping(value);
        // Read as only an array is read: the result is a list of what the function gives.
        // Its length, and what a string has too, do not say which it is.
        return (Object.hasOwn(arrayOwn, key) || Object.hasOwn(arrayMethods, key)) &&
          !["includes", "indexOf", "slice", "concat", "at"].includes(key)
          ? yield* member(listOf(value), key, site)
          : yield* fail(site, inside(`reads .${key} of`, value)!);
      default:
        return yield* fail(
          site,
          `reads .${key} of ${value._tag === "Null" ? "null" : value._tag === "Undef" ? "undefined" : `a ${value._tag}`}`,
        );
    }
  });

  /** A field of an input, read as the code reads it: the run chooses what it holds. */
  const chosen = (value: V): V =>
    value._tag === "Pending" ? (Symbolic.resolve(value, current.run) ?? Value.undef) : value;

  /**
   * What an expression gives, with a field of an input left as it is: the
   * code that asked says whether it has to be looked at.
   */
  const unread: (node: Node, env: Env) => Eval<V> = Effect.fnUntraced(function* (
    node: Node,
    env: Env,
  ) {
    if (WRAPPERS.has(node.type)) return yield* unread(node.expression, env);
    // A name the field was given: `const note = command.note`.
    if (node.type === "Identifier")
      return yield* lookup(node.name, env, { module: env.module, node });
    if (node.type !== "MemberExpression" || node.computed || node.optional)
      return yield* evaluate(node, env);
    const object = yield* evaluate(node.object, env);
    if (object === SHORT) return SHORT;
    return yield* unreadMember(object, node.property.name, { module: env.module, node });
  });

  /** A property of a value, with a field of an input left as it is. */
  const unreadMember = (object: V, key: string, site: Site): Eval<V> => {
    const held = object._tag === "Obj" ? object.fields[key] : undefined;
    return held?._tag === "Pending" &&
      object._tag === "Obj" &&
      !(object.brand && Brands.SEALED.has(object.brand.kind)) &&
      !library.waitMember(object, key, site)
      ? Effect.succeed(held)
      : member(object, key, site);
  };

  /** A value as the solver holds one: a string, a number or a boolean. */
  const scalar = (value: V): Smt.Term | undefined =>
    value._tag === "Term"
      ? value.big || value.quotient
        ? undefined
        : value.term
      : value._tag === "Bool"
        ? Smt.bool(value.value)
        : value._tag === "Num"
          ? Compare.numeric(value)
          : Compare.textual(value);

  /** `value` where `present` holds and `other` where it does not, as one value. */
  const oneOf = (present: Smt.Term, value: V, other: V): V | undefined => {
    const a = scalar(value);
    const b = scalar(other);
    if (!a || !b) return undefined;
    const numbers =
      a.sort !== "Bool" && a.sort !== "String" && b.sort !== "Bool" && b.sort !== "String";
    if (!numbers && a.sort !== b.sort) return undefined;
    const [l, r] = numbers ? Compare.promote(a, b) : [a, b];
    return l.text === r.text
      ? value
      : { _tag: "Term", term: { sort: l.sort, text: `(ite ${present.text} ${l.text} ${r.text})` } };
  };

  /** Whether calling a function only gives a value: no test, no call, nothing written. */
  const givesValue = (fn: V | undefined): fn is V & { readonly _tag: "Fn" } =>
    fn?._tag === "Fn" &&
    !fn.effectful &&
    fn.node.type === "ArrowFunctionExpression" &&
    (fn.node.params as ReadonlyArray<Node>).every((param) => param.type === "Identifier") &&
    fn.node.body.type !== "BlockStatement" &&
    isPlain(fn.node.body);

  /** The function of `effect/Option` a value is, where it is one that only takes a value or a default. */
  const optionReader = (fn: V | undefined): "getOrElse" | "match" | undefined => {
    const name =
      fn?._tag === "Lib" && fn.module === "effect/Option"
        ? fn.path.join(".")
        : fn?._tag === "Native" && fn.given && fn.name.startsWith("Option.")
          ? fn.name.slice("Option.".length)
          : undefined;
    return name === "getOrElse" || name === "match" ? name : undefined;
  };

  const isPipe = (fn: V): boolean =>
    fn._tag === "Lib" && PIPES.has(`${fn.module}:${fn.path.join(".")}`);

  /** What a function gives, or `undefined` where the prover cannot read it. */
  const tried = (run: Eval<V>): Eval<V | undefined> =>
    run.pipe(Effect.catchTag("NotTranslated", () => Effect.succeed(undefined)));

  /**
   * `Option.getOrElse(field, () => other)` and `Option.match(field, cases)`,
   * where the field is an `Option` an input holds that no code looked at, and
   * each case only gives a value: one value, and no path for each case.
   * `step` is the function, and `extra` what it is given after the field.
   * `undefined` for any other call, and the field is then read as it was.
   */
  const defaulted: (
    self: V | undefined,
    step: V | undefined,
    extra: ReadonlyArray<V>,
    site: Site,
  ) => Eval<V | undefined> = Effect.fnUntraced(function* (
    self: V | undefined,
    step: V | undefined,
    extra: ReadonlyArray<V>,
    site: Site,
  ) {
    const reader = optionReader(step);
    if (self?._tag !== "Pending" || !step || !reader) return undefined;
    // `f(field, x)`, or `f(x)` given the field later: what it was given first is kept.
    const given = step._tag === "Native" ? (extra.length === 0 ? step.given : undefined) : extra;
    const [first] = given ?? [];
    const cases =
      reader === "getOrElse"
        ? { onSome: undefined, onNone: first }
        : first?._tag === "Obj"
          ? { onSome: first.fields.onSome, onNone: first.fields.onNone }
          : undefined;
    if (
      given?.length !== 1 ||
      !cases ||
      !givesValue(cases.onNone) ||
      !(cases.onSome === undefined || givesValue(cases.onSome))
    )
      return undefined;
    const held = Symbolic.keep(self, current.run);
    if (!held?.option) return undefined;
    const none = yield* tried(call(cases.onNone, [], site));
    const some = cases.onSome ? yield* tried(call(cases.onSome, [held.value], site)) : held.value;
    return none && some ? oneOf(held.present, some, none) : undefined;
  });

  const truthOf: Interpreter["truth"] = (value, site) => {
    // Whether an opaque function's result is truthy is an input: both ways are tried.
    if (value._tag === "Applied") return Effect.succeed(current.run.truthy(value).text);
    const t = truth(value);
    return t === undefined
      ? fail(site, "tests a value the prover does not model")
      : Effect.succeed(t);
  };

  const decide: Interpreter["decide"] = (value, site) =>
    truthOf(value, site).pipe(
      Effect.flatMap((t) => (typeof t === "boolean" ? Effect.succeed(t) : branch(t))),
    );

  const bind: (pattern: Node, value: V, scope: Scope, env: Env) => Eval<void> = Effect.fnUntraced(
    function* (pattern: Node, value: V, scope: Scope, env: Env) {
      const site: Site = { module: env.module, node: pattern };
      switch (pattern.type) {
        case "Identifier":
          scope.variables.set(pattern.name, value);
          return;
        case "AssignmentPattern":
          if (value._tag === "Applied") return yield* fail(site, inside("defaults", value)!);
          return yield* bind(
            pattern.left,
            chosen(value)._tag === "Undef"
              ? yield* evaluate(pattern.right, { ...env, scope })
              : chosen(value),
            scope,
            env,
          );
        case "ObjectPattern": {
          const taken: Array<string> = [];
          for (const property of pattern.properties as ReadonlyArray<Node>) {
            if (property.type === "RestElement") {
              // `{ a, ...rest }`: what is left of an object whose keys the prover sees.
              if (value._tag !== "Obj")
                return yield* fail(site, "takes the rest of a value the prover cannot see into");
              yield* bind(
                property.argument,
                made(
                  Value.obj(
                    Object.fromEntries(
                      Object.entries(value.fields).filter(([key]) => !taken.includes(key)),
                    ),
                  ),
                ),
                scope,
                env,
              );
              continue;
            }
            // A pattern of an object has properties and a rest, and nothing else.
            /* v8 ignore if -- @preserve */
            if (property.type !== "Property")
              return yield* fail(site, "destructures in a way the prover does not read");
            const named = property.computed
              ? yield* evaluate(property.key, { ...env, scope })
              : Value.str(
                  property.key.type === "Identifier"
                    ? property.key.name
                    : String(property.key.value),
                );
            if (named._tag !== "Str" && named._tag !== "Num")
              return yield* fail(site, "destructures by a key the prover cannot see");
            const key = String(named.value);
            taken.push(key);
            // `const { note } = command`: the name is given the field, and its first use looks at it.
            yield* bind(
              property.value,
              property.value.type === "Identifier" || property.value.type === "AssignmentPattern"
                ? yield* unreadMember(value, key, site)
                : yield* member(value, key, site),
              scope,
              env,
            );
          }
          return;
        }
        case "ArrayPattern": {
          // `const [name] = ref.split("@")`: the first part, however many there are.
          const list =
            value._tag === "List" && value.split && pattern.elements.length === 1
              ? value
              : forced(value);
          for (const [index, element] of (
            pattern.elements as ReadonlyArray<Node | null>
          ).entries()) {
            if (!element) continue;
            if (element.type === "RestElement") {
              if (list._tag !== "Arr")
                return yield* fail(site, "takes the rest of a value that is not a known array");
              yield* bind(
                element.argument,
                made<V>({ _tag: "Arr", items: list.items.slice(index) }),
                scope,
                env,
              );
              continue;
            }
            yield* bind(element, yield* member(list, String(index), site), scope, env);
          }
          return;
        }
        default:
          return yield* fail(site, `binds a ${pattern.type}, which the prover does not read`);
      }
    },
  );

  /** Run a function's body with its parameters bound. */
  const invoke: (fn: V & { readonly _tag: "Fn" }, args: ReadonlyArray<V>) => Eval<V> =
    Effect.fnUntraced(function* (fn: V & { readonly _tag: "Fn" }, args: ReadonlyArray<V>) {
      const scope = child(fn.env.scope);
      const env: Env = { module: fn.env.module, scope };
      for (const [index, parameter] of (fn.node.params as ReadonlyArray<Node>).entries()) {
        if (parameter.type === "RestElement")
          yield* bind(parameter.argument, { _tag: "Arr", items: args.slice(index) }, scope, env);
        else if (parameter.type === "TSParameterProperty") {
          // `constructor(readonly n: number)`: the parameter, and a field of the same name.
          const inner: Node = parameter.parameter;
          yield* bind(inner, args[index] ?? Value.undef, scope, env);
          const name: string = inner.type === "AssignmentPattern" ? inner.left.name : inner.name;
          // A parameter property is written only in a constructor, which is called on the object it makes.
          const self = thisOf(env) as V & { readonly _tag: "Obj" };
          (self.fields as Record<string, V>)[name] = scope.variables.get(name)!;
        } else yield* bind(parameter, args[index] ?? Value.undef, scope, env);
      }
      const body: Node = fn.node.body;
      if (frames.length > MAX_DEPTH)
        return yield* fail(
          { module: fn.env.module, node: fn.node },
          `calls functions more than ${MAX_DEPTH} deep: a function that calls itself with no end`,
        );
      // What the call writes, it may change until it returns.
      const frame = ++calls;
      frames.push(frame);
      const leave = Effect.sync(() => void frames.splice(frames.lastIndexOf(frame), 1));
      if (body.type !== "BlockStatement")
        return yield* evaluate(body, env).pipe(Effect.ensuring(leave));
      const returned = yield* execute(body.body, env).pipe(Effect.ensuring(leave));
      return returned === undefined || returned === BREAK || returned === CONTINUE
        ? Value.undef
        : returned;
    });

  /** Write a property of a value the code made itself. */
  const write = (object: V, key: V, value: V, site: Site): Eval<void> => {
    if (key._tag !== "Str" && key._tag !== "Num")
      return fail(site, "writes a property by a key the prover cannot see");
    // What a class itself holds, written while it is declared or by the function that declared it.
    const read = classes.get(object);
    if (read && (building.has(object) || mine(object))) {
      read.statics[String(key.value)] = value;
      return Effect.void;
    }
    if ((object._tag !== "Obj" && object._tag !== "Arr") || !mine(object))
      return reaches(
        site,
        "changes a value it was given: the prover reads code that changes only what it wrote itself",
      );
    if (object._tag === "Obj") {
      const name = String(key.value);
      const setter =
        accessors.get(object)?.[name]?.set ?? methodOf(instances.get(object), name, "set")?.fn;
      if (setter && !Object.hasOwn(object.fields, name))
        return Effect.asVoid(call(bound(setter, object), [value], site));
      (object.fields as Record<string, V>)[name] = value;
    } else if (typeof key.value === "number" && Number.isInteger(key.value) && key.value >= 0)
      (object.items as Array<V>)[key.value] = value;
    else return fail(site, "writes an array at a place that is not an index");
    return Effect.void;
  };

  /** Give a variable or a property a new value. */
  const assign: (target: Node, value: V, env: Env, site: Site) => Eval<void> = Effect.fnUntraced(
    function* (target: Node, value: V, env: Env, site: Site) {
      if (target.type === "Identifier") {
        for (let scope: Scope | undefined = env.scope; scope; scope = scope.parent) {
          if (scope.variables.has(target.name)) {
            scope.variables.set(target.name, value);
            return;
          }
        }
        return yield* reaches(site, `assigns to ${target.name}, which is not a local variable`);
      }
      if (target.type === "ArrayPattern" || target.type === "ObjectPattern") {
        // `[x, y] = pair`: each name is bound as a declaration binds it, then given to the variable it names.
        const bound = child(env.scope);
        yield* bind(target, value, bound, { ...env, scope: bound });
        for (const [name, part] of bound.variables)
          yield* assign(
            { type: "Identifier", name, start: target.start, end: target.end },
            part,
            env,
            site,
          );
        return;
      }
      if (target.type !== "MemberExpression")
        return yield* reaches(site, "assigns in a way the prover does not read");
      const object = yield* evaluate(target.object, env);
      const key = target.computed
        ? yield* evaluate(target.property, env)
        : Value.str(keyNameOf(target.property)!);
      return yield* write(object, key, value, site);
    },
  );

  /** One turn of a loop: `BREAK` to leave it, a value to return, or nothing to go on. */
  const turn = (body: Node, env: Env, label?: string): Eval<V | undefined> =>
    execute([body], env).pipe(
      Effect.map((returned) =>
        returned === CONTINUE || (label && returned === toLabel("continue", label))
          ? undefined
          : label && returned === toLabel("break", label)
            ? BREAK
            : returned,
      ),
    );

  /** `**` and the operators of bits: worked out where the numbers are ones the code writes. */
  const beyond = (operator: string, left: V, right: V, site: Site): Eval<V> | undefined => {
    if (operator === "**") {
      if (left._tag === "Num" && right._tag === "Num")
        return Effect.succeed(Value.num(left.value ** right.value));
      const power =
        right._tag === "Num" ? right.value : right._tag === "Big" ? Number(right.value) : undefined;
      if (power === undefined || !Number.isInteger(power) || power < 0 || power > MAX_POWER)
        return fail(site, "raises a number to a power the prover cannot see");
      const big = Value.isBig(left);
      if (big !== (right._tag === "Big")) return fail(site, "applies ** to a bigint and a number");
      return Effect.gen(function* () {
        let out: V = big ? { _tag: "Big", value: 1n } : Value.num(1);
        for (let turns = 0; turns < power; turns++) out = yield* arithmetic("*", out, left, site);
        return out;
      });
    }
    if (!BITS.has(operator)) return undefined;
    if (left._tag === "Num" && right._tag === "Num") {
      const [l, r] = [left.value, right.value];
      return Effect.succeed(
        Value.num(
          operator === "&"
            ? l & r
            : operator === "|"
              ? l | r
              : operator === "^"
                ? l ^ r
                : operator === "<<"
                  ? l << r
                  : operator === ">>"
                    ? l >> r
                    : l >>> r,
        ),
      );
    }
    if (left._tag === "Big" && right._tag === "Big" && operator !== ">>>") {
      const [l, r] = [left.value, right.value];
      return Effect.succeed<V>({
        _tag: "Big",
        value:
          operator === "&"
            ? l & r
            : operator === "|"
              ? l | r
              : operator === "^"
                ? l ^ r
                : operator === "<<"
                  ? l << r
                  : l >> r,
      });
    }
    return fail(site, `applies ${operator} to a number an input holds`);
  };

  /** Whether a loop goes on. What an input decides, the prover cannot count the turns of. */
  const goesOn: (
    test: Node | null,
    env: Env,
    site: Site,
    decided: { turns: number },
  ) => Eval<boolean> = Effect.fnUntraced(function* (
    test: Node | null,
    env: Env,
    site: Site,
    decided: { turns: number },
  ) {
    if (!test) return true;
    const t = yield* truthOf(yield* evaluate(test, env), site);
    if (t === true || t === "true") return true;
    if (t === false || t === "false") return false;
    // An input decides: each way it can go is a path, as long as the inputs allow another turn.
    if (++decided.turns > MAX_DECIDED)
      return yield* fail(
        site,
        `loops more than ${MAX_DECIDED} times, a number of times that depends on an input`,
      );
    return yield* branch(t);
  });

  /** What a loop or a spread goes over: what an opaque function returned is a list of what it gives. */
  const iterate = (value: V, site: Site): Eval<ReadonlyArray<V> | undefined> => {
    // A `Map` gives its entries as pairs, and a `Set` its items, in the order they were put in.
    const keeper = kept.get(value);
    if (keeper)
      return Effect.succeed(
        keeper.entries.map(([k, v]): V =>
          keeper.kind === "Map" ? made<V>({ _tag: "Arr", items: [k, v] }) : k,
        ),
      );
    // What the library gave that can be gone over: its items, as far as each is a value.
    if (value._tag === "Host" && isIterable(value.value)) {
      const items: Array<V> = [];
      for (const item of value.value) {
        const made_ = Known.known(item, value.name);
        // A pure module's value is made of what the code gave it, so the prover holds each item, and
        // none the tables can make runs past MAX_TURNS in the time a test has: this guards a loop that never ends.
        /* v8 ignore if -- @preserve */
        if (!made_ || items.length >= MAX_TURNS)
          return fail(site, `goes over ${value.name}, whose items the prover cannot see`);
        items.push(made_);
      }
      return Effect.succeed(items);
    }
    // A generator is run to its end: each value it yields, in order.
    const generator = generators.get(value);
    if (generator) {
      const items: Array<V> = [];
      return Effect.as(
        through(generator, (item) => {
          // A generator gone over to its end that does not end does not end in the code either.
          /* v8 ignore if -- @preserve */
          if (items.length >= MAX_TURNS)
            return fail(site, `goes over a generator that has not ended after ${MAX_TURNS} values`);
          return Effect.sync(() => {
            items.push(item);
            return true;
          });
        }),
        items,
      );
    }
    return library.iterate(value._tag === "Applied" ? listOf(value) : value, site);
  };

  /** A call that has no reading of an opaque function's result is tried again with the result as what it works on. */
  const retaken =
    (fn: V, args: ReadonlyArray<V>, site: Site) =>
    (made: Eval<V>): Eval<V> =>
      args[0]?._tag === "Applied"
        ? made.pipe(
            Effect.catchTag("NotTranslated", (stop) => {
              const again = stop.reaches ? undefined : reshaped(fn, args);
              return again
                ? again.pipe(Effect.flatMap((taken) => call(fn, taken, site)))
                : Effect.fail(stop);
            }),
          )
        : made;

  /**
   * What a function the prover does not read the code of is given: an object
   * the code wrote, or an input holds, with every field chosen. An event or a
   * command is read by its fields, one at a time, and stays as it is.
   */
  const whole = (value: V): V =>
    value._tag === "Obj" && (value.brand === undefined || value.brand.kind === "Data")
      ? Symbolic.settle(value, current.run)
      : value;

  /** Whether a library function only keeps what it is given, and looks at none of it. */
  const passes = (fn: V & { readonly _tag: "Lib" }): boolean =>
    PASSES.has(`${fn.module}:${fn.path.join(".")}`);

  const call: Interpreter["call"] = (fn, args, site) => {
    switch (fn._tag) {
      case "Fn":
        if (fn.node.async) return reaches(site, "calls an async function");
        // A generator's body runs when it is yielded, as an effect does, or when it is gone over.
        if (fn.node.generator || fn.effectful) {
          const made_: V = {
            _tag: "Effect",
            // Yielded as an effect, a `yield` in it is the effect's own, whatever is around it.
            run: Effect.suspend(() => invoke(yielding(fn, Value.undef), args)),
          };
          if (fn.node.generator) generators.set(made_, { fn, args });
          return Effect.succeed(made_);
        }
        const real = fn.real;
        if (real === undefined) return invoke(fn, args);
        // An exported function whose body the prover cannot read is a value it does not look inside.
        // What the body chose and assumed before it stopped stays: the call is not read on
        // the inputs of this path, and is read on the others.
        return invoke(fn, args).pipe(
          Effect.catchTag("NotTranslated", (stop) =>
            stop.reaches ? Effect.fail(stop) : Effect.succeed(applied(real, args, stop.reason)),
          ),
        );
      case "Native":
        return fn.call(args.map(whole), site).pipe(retaken(fn, args, site));
      case "Lib": {
        // A library function goes over what it is given: every field of it is chosen first.
        if (library.models(fn)) {
          // A service is an effect that gives what is provided for it: `Effect.map(Rate, f)`.
          const served = fn.module === "effect/Effect" && fn.path.length === 1;
          const serving = (given: ReadonlyArray<V>, at: Site): ReadonlyArray<V> => {
            const first = given[0];
            const name = fn.path[0];
            return served &&
              first?._tag === "Host" &&
              isService(first.value) &&
              name !== "service" &&
              name !== "serviceOption" &&
              // It is given the service itself, and gives an effect of its own.
              name !== "updateServiceScoped" &&
              // Written to be given the effect by `pipe`, the service is what comes first.
              !(
                // `served` has checked the path has a name.
                ["provideService", "updateService", "provideServiceEffect"].includes(name!) &&
                given.length < 3
              )
              ? [
                  { _tag: "Effect", run: Effect.suspend(() => settle(first, at)) },
                  ...given.slice(1),
                ]
              : given;
          };
          const taken = serving(args, site);
          return library.call(fn, passes(fn) ? taken : taken.map(whole), site).pipe(
            // Written to be given the effect by `pipe`: the service is what it is given then.
            Effect.map((gave) =>
              served && gave._tag === "Native"
                ? {
                    ...gave,
                    call: (given: ReadonlyArray<V>, at: Site) => gave.call(serving(given, at), at),
                  }
                : gave,
            ),
            retaken(fn, args, site),
          );
        }
        const given = loader.opaque(fn.host, fn.path.at(-1));
        if (given) return Effect.succeed(applied(given, args, "is opaque"));
        // A function of Node's that gives the same result for the same arguments.
        return typeof fn.host === "function" && PURE.has(`${fn.module}:${fn.path.join(".")}`)
          ? Effect.succeed(
              applied(
                {
                  name: fn.path.at(-1)!,
                  call: fn.host as (...args: ReadonlyArray<unknown>) => unknown,
                },
                args,
                `is a function of ${fn.module}, which is not code the prover reads`,
              ),
            )
          : library.call(fn, args, site);
      }
      case "Host": {
        const given = loader.opaque(fn.value, fn.name.slice(fn.name.lastIndexOf(".") + 1));
        return given
          ? Effect.succeed(applied(given, args, "is opaque"))
          : (hooks.host?.(fn.value, args, site) ??
              reaches(site, `calls ${fn.name}, which is outside the code the prover reads`));
      }
      case "Opaque":
        return reaches(site, `calls ${fn.what}, which the prover does not model`);
      default:
        return reaches(site, "calls something that is not a function");
    }
  };

  const settle: Interpreter["settle"] = (value, site) => {
    // Inside `Option.gen` and `Result.gen`, an `Option` and a `Result` give what they hold.
    const generated = library.yielded(value);
    if (generated) return generated;
    if (value._tag === "Effect") return value.run;
    if (value._tag === "Obj" && value.brand?.kind === "Rejection")
      return Effect.fail(new Value.Rejected({ rejection: value }));
    // An error of `Data.TaggedError` or `Schema.TaggedError` fails with itself.
    if (value._tag === "Obj" && value.brand?.kind === "Data" && isError(value.brand.cls))
      return Effect.fail(new Value.Rejected({ rejection: value }));
    if (value._tag === "Host") {
      const service = hooks.service?.(value.value, site);
      if (service) return Effect.succeed(service);
    }
    if (value._tag === "Host" && isContextTag(value.value)) {
      const tag = value.value;
      const key = `${current.run.label}${tag.key}`;
      // What the code provides around an effect is what the effect reads, whatever was read outside it.
      const given = hooks.provided.get(tag);
      if (given) {
        if (!current.run.contexts.has(key)) current.run.contexts.set(key, { tag, value: given });
        return Effect.succeed(given);
      }
      const known = current.run.contexts.get(key);
      if (known) return Effect.succeed(known.value);
      const made = Symbolic.symbolic(
        Symbolic.typeOf(tag.schema)!,
        `${current.run.label}${tag.key.slice(tag.key.lastIndexOf("/") + 1)}`,
        current.run,
      );
      current.run.contexts.set(key, { tag, value: made });
      return Effect.succeed(made);
    }
    if (value._tag === "Host" && isService(value.value)) {
      // A service: what the code around provides, or what the service itself gives when none does.
      const given = hooks.provided.get(value.value);
      if (given) return Effect.succeed(given);
      const fallback = value.value.defaultValue;
      const made_ =
        typeof fallback === "function"
          ? Known.known((fallback as () => unknown)(), value.name)
          : undefined;
      return made_
        ? Effect.succeed(made_)
        : reaches(site, `yields ${value.name}, a service that nothing around it provides`);
    }
    if (value._tag === "Lib") {
      const named = [value.module.replace(/^effect\//, ""), ...value.path].join(".");
      const judged = Judged.reasonOf(value.module, value.path);
      return reaches(
        site,
        judged
          ? `yields ${named}, which ${judged}`
          : `yields ${named}, which the prover has no model for`,
      );
    }
    return reaches(site, "yields a value the prover has no model for");
  };

  /**
   * A schema's class, and a schema's `make`, throw where a value does not fit
   * the schema: the path splits there, as the real constructor does. What it
   * throws is an `Error` whose message the prover does not write.
   */
  const refuses = (values: ReadonlyArray<readonly [V | undefined, SchemaAST.AST]>): Eval<void> =>
    Effect.gen(function* () {
      const formula = Symbolic.fitAll(values, current.run);
      if (formula === "true") return;
      if (formula !== "false" && (yield* branch(formula))) return;
      const error = Value.obj({
        name: Value.str("Error"),
        message: { _tag: "Opaque", what: "the message of a schema's refusal" },
      });
      errorNames.set(error, "Error");
      return yield* new Value.Rejected({ rejection: error, defect: true });
    });

  /** An instance of a class of `effect/Data` or `effect/Schema`: its fields, and its tag. */
  const constructData = (
    cls: V & { readonly _tag: "Host" },
    args: ReadonlyArray<V>,
    site: Site,
  ): Eval<V> => {
    const [input] = args;
    if (input !== undefined && input._tag !== "Obj" && input._tag !== "Undef")
      return fail(site, `constructs ${cls.name} from a value the prover cannot see into`);
    const fields: Record<string, V> = { ...(input?._tag === "Obj" ? input.fields : {}) };
    const checked: Array<readonly [V | undefined, SchemaAST.AST]> = [];
    const declared = (cls.value as { readonly fields?: unknown }).fields;
    if (Symbolic.typeOf(cls.value) !== undefined && typeof declared === "object" && declared) {
      // A schema's class refuses fields its schema does not allow, and knows its own tag.
      for (const [key, schema] of Object.entries(declared)) {
        // Every field a schema's class declares is a schema.
        const ast = Symbolic.typeOf(schema)!;
        if (key === "_tag" && ast._tag === "Literal" && typeof ast.literal === "string")
          fields._tag = Value.str(ast.literal);
        checked.push([fields[key], ast]);
      }
    } else {
      const tag = tagOfClass(cls.value);
      if (tag !== undefined) fields._tag = Value.str(tag);
    }
    return Effect.as(refuses(checked), Value.obj(fields, dataBrand(cls.value)));
  };

  const construct: (cls: V, args: ReadonlyArray<V>, site: Site) => Eval<V> = Effect.fnUntraced(
    function* (cls: V, args: ReadonlyArray<V>, site: Site) {
      if (cls._tag === "Host" && !isDomainClass(cls.value) && isDataClass(cls.value))
        return yield* constructData(cls, args, site);
      if (cls._tag === "Native" && (library.isClass(cls) || ERROR_CLASSES.has(cls)))
        return yield* cls.call(args, site);
      if (cls._tag === "Lib" && library.constructed(cls.module, cls.path))
        return yield* call(cls, args, site);
      if (cls === BYTES) return yield* bytesOf(args, site);
      if (cls === KEEPERS.get("Map")) return yield* keeping("Map", args[0], site);
      if (cls === KEEPERS.get("Set")) return yield* keeping("Set", args[0], site);
      if (classes.has(cls)) {
        const instance = made<V & { readonly _tag: "Obj" }>({ _tag: "Obj", fields: {} });
        instances.set(instance, cls);
        yield* initialise(cls, instance, args, site);
        return instance;
      }
      const hosted = cls._tag === "Host" ? library.constructHost(cls.value, args, site) : undefined;
      if (hosted) return yield* hosted;
      if (cls._tag !== "Host" || !isDomainClass(cls.value))
        return yield* reaches(
          site,
          `constructs ${cls._tag === "Host" ? cls.name : "a class"}, which is not an event, a rejection or a command`,
        );
      const domain = cls.value;
      const [input] = args;
      if (input !== undefined && input._tag !== "Obj" && input._tag !== "Undef")
        return yield* fail(
          site,
          `constructs ${domain.tag} from a value the prover cannot see into`,
        );
      const fields: Record<string, V> = {
        ...(input?._tag === "Obj" ? input.fields : {}),
        _tag: Value.str(domain.tag),
      };
      const checked: Array<readonly [V | undefined, SchemaAST.AST]> = [];
      // Every field a domain class declares is a schema.
      for (const [key, schema] of Object.entries(domain.fields))
        checked.push([fields[key], Symbolic.typeOf(schema)!]);
      yield* refuses(checked);
      const brand: Brand = { kind: domain.kind, cls: domain };
      return Value.obj(fields, brand);
    },
  );

  const arithmetic: (operator: string, a: V, b: V, site: Site) => Eval<V> = (
    operator,
    a,
    b,
    site,
  ) => {
    if (a._tag === "Applied" || b._tag === "Applied") {
      // What an opaque function returned, next to a number or text, is one too.
      const [l, r] = [alike(a, b), alike(b, a)];
      if (l !== a || r !== b) return arithmetic(operator, l, r, site);
    }
    const x = Compare.numeric(a);
    const y = Compare.numeric(b);
    if (x && y) {
      const big = Value.isBig(a);
      if (big !== Value.isBig(b)) return fail(site, `applies ${operator} to a bigint and a number`);
      if (a._tag === "Big" && b._tag === "Big") {
        const l = a.value;
        const r = b.value;
        if ((operator === "/" || operator === "%") && r === 0n)
          return fail(site, "divides a bigint by zero");
        const folded =
          operator === "+"
            ? l + r
            : operator === "-"
              ? l - r
              : operator === "*"
                ? l * r
                : operator === "/"
                  ? l / r
                  : operator === "%"
                    ? l % r
                    : operator === "<"
                      ? l < r
                      : operator === "<="
                        ? l <= r
                        : operator === ">"
                          ? l > r
                          : l >= r;
        return Effect.succeed<V>(
          typeof folded === "bigint" ? { _tag: "Big", value: folded } : Value.bool(folded),
        );
      }
      if (a._tag === "Num" && b._tag === "Num") {
        const l = a.value;
        const r = b.value;
        const folded =
          operator === "+"
            ? l + r
            : operator === "-"
              ? l - r
              : operator === "*"
                ? l * r
                : operator === "/"
                  ? l / r
                  : operator === "%"
                    ? l % r
                    : operator === "<"
                      ? l < r
                      : operator === "<="
                        ? l <= r
                        : operator === ">"
                          ? l > r
                          : l >= r;
        return Effect.succeed(typeof folded === "number" ? Value.num(folded) : Value.bool(folded));
      }
      if (operator === "/" || operator === "%") {
        // A whole number over a whole number the code writes: the solver divides those exactly.
        const divisor = b._tag === "Num" ? b.value : b._tag === "Big" ? Number(b.value) : undefined;
        if (
          divisor === undefined ||
          divisor === 0 ||
          !Number.isSafeInteger(divisor) ||
          x.sort !== "Int"
        )
          return fail(
            site,
            `divides with ${operator} in a way the prover does not translate: it reads a whole number divided by a whole number the code writes`,
          );
        const size = Math.abs(divisor);
        // JavaScript's remainder takes the sign of what is divided; the solver's is never negative.
        if (operator === "%")
          return Effect.succeed<V>({
            _tag: "Term",
            term: {
              sort: "Int",
              text: `(ite (>= ${x.text} 0) (mod ${x.text} ${size}) (- (mod (- ${x.text}) ${size})))`,
            },
            ...(big ? { big: true as const } : {}),
          });
        if (big) {
          // A bigint divides towards zero.
          const towards = `(ite (>= ${x.text} 0) (div ${x.text} ${size}) (- (div (- ${x.text}) ${size})))`;
          return Effect.succeed<V>({
            _tag: "Term",
            term: { sort: "Int", text: divisor > 0 ? towards : `(- ${towards})` },
            big: true,
          });
        }
        return Effect.succeed<V>({
          _tag: "Term",
          term: { sort: "Real", text: `(/ (to_real ${x.text}) ${Smt.real(divisor).text})` },
          quotient: { dividend: x.text, divisor },
        });
      }
      const [l, r] = Compare.promote(x, y);
      // A solver counts exactly, and JavaScript rounds: a tenth and two tenths are not
      // three tenths there. Whole numbers agree, and so does comparing any two numbers.
      if (l.sort === "Real" && (operator === "+" || operator === "-" || operator === "*"))
        return fail(
          site,
          `applies ${operator} to numbers that may not be whole, which JavaScript rounds and the prover does not`,
        );
      // A division is rounded too. It still compares with a whole number as the exact one does.
      if ((isQuotient(a) && y.sort !== "Int") || (isQuotient(b) && x.sort !== "Int"))
        return fail(
          site,
          `compares a division with a number that may not be whole, which JavaScript rounds and the prover does not`,
        );
      const text = `(${operator} ${l.text} ${r.text})`;
      return Effect.succeed<V>(
        operator === "+" || operator === "-" || operator === "*"
          ? { _tag: "Term", term: { sort: l.sort, text }, ...(big ? { big: true as const } : {}) }
          : Value.term("Bool", text),
      );
    }
    // `+` joins text only where one side is text: otherwise it adds, as numbers.
    if (operator === "+" && (textual(a) || textual(b))) {
      // A number in a string is its text. The solver knows the text of a
      // number only as the real `String` gives it, one number at a time.
      const written = (v: V) =>
        textual(v) ??
        (v._tag === "Num" || v._tag === "Big" || v._tag === "Bool"
          ? Smt.string(String(v.value))
          : v._tag === "Null" || v._tag === "Undef"
            ? Smt.string(v._tag === "Null" ? "null" : "undefined")
            : v._tag === "Term" && v.term.sort === "Bool"
              ? ({ sort: "String", text: `(ite ${v.term.text} "true" "false")` } as const)
              : v._tag === "Term" && (v.term.sort === "Int" || v.term.sort === "Real")
                ? current.run.apply(
                    `String of ${v.term.sort}`,
                    v.term,
                    "String",
                    String,
                    undefined,
                    true,
                  )
                : undefined);
      const s = written(a);
      const t = written(b);
      if (s && t)
        return Effect.succeed(
          a._tag !== "Term" && b._tag !== "Term"
            ? Value.str(shown(a) + shown(b))
            : Value.term("String", `(str.++ ${s.text} ${t.text})`),
        );
    }
    return fail(
      site,
      inside(`applies ${operator} to`, a, b) ??
        `applies ${operator} to values the prover cannot do arithmetic on`,
    );
  };

  const evaluate: Interpreter["evaluate"] = Effect.fnUntraced(function* (node: Node, env: Env) {
    const site: Site = { module: env.module, node };
    switch (node.type) {
      case "Literal": {
        const value: unknown = node.value;
        if (typeof value === "number") return Value.num(value);
        if (typeof value === "string") return Value.str(value);
        if (typeof value === "boolean") return Value.bool(value);
        if (typeof node.bigint === "string") return { _tag: "Big", value: BigInt(node.bigint) };
        // A regular expression: the language's own, made each time the code comes to it.
        if (node.regex)
          // The file was imported before it is read, so the language took the expression already.
          return {
            _tag: "Host",
            value: new RegExp(node.regex.pattern, node.regex.flags),
            name: "a regular expression",
          } satisfies V;
        // What is left of the language's literals is `null`.
        return Value.nil;
      }
      case "TemplateLiteral": {
        let out: V = Value.str("");
        for (const [index, quasi] of (node.quasis as ReadonlyArray<Node>).entries()) {
          // A template with no tag is text: an escape it cannot read is a syntax error.
          out = yield* arithmetic("+", out, Value.str(quasi.value.cooked!), site);
          const expression = node.expressions[index] as Node | undefined;
          if (expression) out = yield* arithmetic("+", out, yield* evaluate(expression, env), site);
        }
        return out;
      }
      case "Identifier":
        // A name given a field of an input no code looked at: this use looks at it.
        return chosen(yield* lookup(node.name, env, site));
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
        return yield* evaluate(node.expression, env);
      case "ChainExpression": {
        const made = yield* evaluate(node.expression, env);
        return made === SHORT ? Value.undef : made;
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return { _tag: "Fn", node, env, effectful: false };
      case "ClassExpression":
        return yield* classOf(node, env, node.id?.name ?? "a class");
      case "ThisExpression": {
        const self = thisOf(env);
        return self ?? (yield* fail(site, "uses this where nothing is it"));
      }
      case "MemberExpression": {
        if (node.object.type === "Super") {
          // `super.total()`: the method of the class this one extends, on this object.
          const self = thisOf(env);
          const from = thisOf(env, "~class");
          const parent = from ? classes.get(from)?.parent : undefined;
          const key = node.computed ? undefined : keyNameOf(node.property);
          const found =
            key === undefined
              ? undefined
              : (methodOf(parent, key, "method", self !== undefined && classes.has(self)) ??
                methodOf(parent, key, "get", self !== undefined && classes.has(self)));
          if (!self || !found)
            return yield* fail(site, "uses super where the prover cannot read it");
          const got = bound(found.fn, self, found.cls);
          return found.fn._tag === "Fn" && methodOf(parent, key!, "method")
            ? got
            : yield* call(got, [], site);
        }
        const object = yield* evaluate(node.object, env);
        if (object === SHORT) return SHORT;
        if (node.optional && (object._tag === "Null" || object._tag === "Undef")) return SHORT;
        const key = node.computed
          ? yield* evaluate(node.property, env)
          : Value.str(keyNameOf(node.property)!);
        if (key._tag === "Term" && key.term.sort === "Int" && key.big !== true) {
          const list = forced(object);
          if (list._tag === "Arr") return yield* placed(list.items, key.term.text, false);
        }
        return key._tag === "Str" || key._tag === "Num"
          ? yield* member(object, String(key.value), site)
          : yield* fail(site, "reads a property by a key the prover cannot see");
      }
      case "CallExpression": {
        if (node.callee.type === "Super") {
          const parent = thisOf(env, "~super");
          // `super()` is written in a class that extends another, which the prover read to read this one.
          /* v8 ignore if -- @preserve */
          if (!parent) return yield* fail(site, "calls super where the prover cannot read it");
          const given: Array<V> = [];
          for (const argument of node.arguments as ReadonlyArray<Node>)
            given.push(yield* evaluate(argument, env));
          return yield* call(parent, given, site);
        }
        // `field.pipe(f)`: the field is not looked at before `f` is known.
        const receiver =
          node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          !node.callee.optional &&
          node.callee.property.name === "pipe"
            ? yield* unread(node.callee.object, env)
            : undefined;
        if (receiver === SHORT) return SHORT;
        const callee =
          receiver === undefined
            ? yield* evaluate(node.callee, env)
            : receiver._tag === "Pending"
              ? receiver
              : yield* member(receiver, "pipe", { module: env.module, node: node.callee });
        if (callee === SHORT) return SHORT;
        if (node.optional && (callee._tag === "Null" || callee._tag === "Undef")) return SHORT;
        // An `Option` an input holds is not looked at before the function it is given to is known.
        const lazily = optionReader(callee) !== undefined || isPipe(callee);
        const args: Array<V> = [];
        for (const [index, argument] of (node.arguments as ReadonlyArray<Node>).entries()) {
          if (argument.type === "SpreadElement") {
            const spread = yield* iterate(yield* evaluate(argument.argument, env), site);
            if (!spread) return yield* fail(site, "spreads arguments that are not a known array");
            args.push(...spread);
          } else
            args.push(
              index === 0 && lazily ? yield* unread(argument, env) : yield* evaluate(argument, env),
            );
        }
        // `field.pipe(f, g)` and `pipe(field, f, g)`: `f` reads the field, and `g` what `f` gave.
        const [self, ...steps] = callee._tag === "Pending" ? [callee, ...args] : args;
        const piped = callee._tag === "Pending" || isPipe(callee);
        const either = piped
          ? yield* defaulted(self, steps[0], [], site)
          : yield* defaulted(self, callee, steps, site);
        if (either && piped) {
          let value = either;
          for (const step of steps.slice(1)) value = yield* call(step, [value], site);
          return value;
        }
        if (either) return either;
        const given = self?._tag === "Pending" ? [chosen(self), ...steps] : args;
        return callee._tag === "Pending"
          ? yield* call(
              yield* member(given[0]!, "pipe", { module: env.module, node: node.callee }),
              steps,
              site,
            )
          : yield* call(callee, given, site);
      }
      case "NewExpression": {
        const cls = yield* evaluate(node.callee, env);
        const args: Array<V> = [];
        for (const argument of node.arguments as ReadonlyArray<Node>)
          args.push(yield* evaluate(argument, env));
        return yield* construct(cls, args, site);
      }
      case "YieldExpression": {
        // In a generator that is gone over, a value it yields goes to the loop that goes over it.
        const sink = sinkOf(env);
        if (sink && !node.delegate)
          return yield* call(
            sink,
            [node.argument ? yield* evaluate(node.argument, env) : Value.undef],
            site,
          );
        if (sink && node.argument) {
          // `yield* other`: each value the other gives, in turn.
          const items = yield* iterate(yield* evaluate(node.argument, env), site);
          if (!items) return yield* fail(site, "yields each of something that is not a list");
          for (const item of items) yield* call(sink, [item], site);
          return Value.undef;
        }
        return node.delegate && node.argument
          ? yield* settle(yield* evaluate(node.argument, env), site).pipe(
              // An effect that fails leaves the generator: its `try` does not see the failure.
              Effect.mapError((stop) =>
                stop._tag === "Rejected" && stop.yielded !== true
                  ? new Value.Rejected({
                      rejection: stop.rejection,
                      ...(stop.defect === true ? { defect: true } : {}),
                      yielded: true,
                    })
                  : stop,
              ),
            )
          : yield* fail(site, "yields without a star");
      }
      case "SequenceExpression": {
        // `(a, b)`: each is run, and the last is what it gives.
        let last: V = Value.undef;
        for (const each of node.expressions as ReadonlyArray<Node>)
          last = yield* evaluate(each, env);
        return last;
      }
      case "ConditionalExpression":
        return (yield* decide(yield* evaluate(node.test, env), site))
          ? yield* evaluate(node.consequent, env)
          : yield* evaluate(node.alternate, env);
      case "LogicalExpression": {
        const read =
          node.operator === "??" && isPlain(node.right)
            ? yield* unread(node.left, env)
            : yield* evaluate(node.left, env);
        // `field ?? other`, where both are values the solver holds: one value, and no path each way.
        const held = read._tag === "Pending" ? Symbolic.keep(read, current.run) : undefined;
        const other = held && !held.option ? yield* tried(evaluate(node.right, env)) : undefined;
        const either = held && other ? oneOf(held.present, held.value, other) : undefined;
        if (either) return either;
        const left = chosen(read);
        if (node.operator === "??" && left._tag === "Applied")
          return yield* fail(site, inside("uses ?? on", left)!);
        if (node.operator === "??")
          return left._tag === "Null" || left._tag === "Undef"
            ? yield* evaluate(node.right, env)
            : left;
        const truthy = yield* decide(left, site);
        // On the side that keeps the left operand, it is known true (or false) here.
        const kept = left._tag === "Term" && left.term.sort === "Bool" ? Value.bool(truthy) : left;
        return (node.operator === "&&") === truthy ? yield* evaluate(node.right, env) : kept;
      }
      case "UnaryExpression": {
        if (node.operator === "delete") {
          const target: Node = node.argument;
          if (target.type !== "MemberExpression" || target.optional)
            return yield* fail(site, "deletes something that is not a property");
          const object = yield* evaluate(target.object, env);
          const key = target.computed
            ? yield* evaluate(target.property, env)
            : Value.str(keyNameOf(target.property)!);
          if (object._tag !== "Obj" || object.brand || (key._tag !== "Str" && key._tag !== "Num"))
            return yield* fail(site, "deletes a property of a value the prover cannot see into");
          if (!mine(object))
            return yield* reaches(
              site,
              "changes a value it was given: the prover reads code that changes only what it wrote itself",
            );
          delete (object.fields as Record<string, V>)[String(key.value)];
          return Value.bool(true);
        }
        const argument = yield* evaluate(node.argument, env);
        if (node.operator === "!") {
          const t = yield* truthOf(argument, site);
          return fromTruth(typeof t === "boolean" ? !t : Smt.not(t));
        }
        if (node.operator === "-")
          return yield* arithmetic(
            "-",
            Value.isBig(argument) ? { _tag: "Big", value: 0n } : Value.num(0),
            argument,
            site,
          );
        if (node.operator === "+" && Compare.numeric(argument) && !Value.isBig(argument))
          return argument;
        // `void x`: `x` is run, and nothing is given.
        if (node.operator === "void") return Value.undef;
        if (node.operator === "typeof") {
          const kind = kindOf(argument);
          if (kind !== undefined) return Value.str(kind);
        }
        if (node.operator === "~")
          return argument._tag === "Num"
            ? Value.num(~argument.value)
            : argument._tag === "Big"
              ? made<V>({ _tag: "Big", value: ~argument.value })
              : yield* fail(site, "applies ~ to a number an input holds");
        return yield* fail(site, `uses ${node.operator}, which the prover does not translate`);
      }
      case "BinaryExpression": {
        const left = yield* evaluate(node.left, env);
        const right = yield* evaluate(node.right, env);
        if (node.operator === "===" || node.operator === "!==") {
          const equal = sameAs(left, right);
          if (equal === undefined)
            return yield* fail(
              site,
              inside("compares", left, right) ?? "compares values the prover does not model",
            );
          return fromTruth(
            node.operator === "===" ? equal : typeof equal === "boolean" ? !equal : Smt.not(equal),
          );
        }
        if (["+", "-", "*", "/", "%", "<", "<=", ">", ">="].includes(node.operator))
          return yield* arithmetic(node.operator, left, right, site);
        const more = beyond(node.operator, left, right, site);
        if (more) return yield* more;
        if (node.operator === "==" || node.operator === "!=") {
          // `x == null`: nothing, of either kind.
          const nothing = (v: V) => v._tag === "Null" || v._tag === "Undef";
          // Two values of one kind are `==` when they are `===`: nothing is turned into anything.
          const kind = kindOf(left);
          const alikeKinds =
            kind !== undefined &&
            kind === kindOf(right) &&
            kind !== "object" &&
            kind !== "function";
          const equal =
            !nothing(left) && !nothing(right) && alikeKinds ? sameAs(left, right) : undefined;
          if (equal !== undefined)
            return fromTruth(
              node.operator === "==" ? equal : typeof equal === "boolean" ? !equal : Smt.not(equal),
            );
          // Two values the code writes: the language's own `==`, whatever it turns into what.
          const [l, r] = [primitive(left), primitive(right)];
          if (l && r) return Value.bool(loosely(l.value, r.value) === (node.operator === "=="));
          if (!nothing(left) && !nothing(right))
            return yield* fail(site, `uses ${node.operator}, where the prover reads ===`);
          const other = nothing(left) ? right : left;
          if (other._tag === "Opaque" || other._tag === "Applied")
            return yield* fail(
              site,
              inside("compares", other) ?? "compares values the prover does not model",
            );
          return Value.bool(nothing(other) === (node.operator === "=="));
        }
        if (node.operator === "in") {
          if ((left._tag !== "Str" && left._tag !== "Num") || right._tag !== "Obj")
            return yield* fail(site, "uses in on values the prover cannot see into");
          return Value.bool(
            Object.hasOwn((forced(right) as typeof right).fields, String(left.value)),
          );
        }
        // The last of the language's binary operators.
        return yield* instanceOf(left, right, site);
      }
      case "TaggedTemplateExpression": {
        // The function is given the text between the values, and then each value.
        const tag = yield* evaluate(node.tag, env);
        const quasi: Node = node.quasi;
        const texts: V = made<V>({
          _tag: "Arr",
          // A tag is given `undefined` for text with an escape the language cannot read.
          items: (quasi.quasis as ReadonlyArray<Node>).map((each) =>
            typeof each.value.cooked === "string" ? Value.str(each.value.cooked) : Value.undef,
          ),
        });
        const values: Array<V> = [];
        for (const each of quasi.expressions as ReadonlyArray<Node>)
          values.push(yield* evaluate(each, env));
        return yield* call(tag, [texts, ...values], site);
      }
      case "ObjectExpression": {
        const fields: Record<string, V> = {};
        const pending: Record<string, { get?: V; set?: V }> = {};
        for (const property of node.properties as ReadonlyArray<Node>) {
          if (property.type === "SpreadElement") {
            const spread = yield* evaluate(property.argument, env);
            if (spread._tag === "Obj" && spread.brand?.kind !== "Option")
              Object.assign(fields, spread.fields);
            else if (spread._tag !== "Null" && spread._tag !== "Undef")
              return yield* fail(site, "spreads a value the prover cannot see into");
            continue;
          }
          // A getter runs when the property is read: the prover reads a property as the value it holds.
          if (property.kind === "get" || property.kind === "set") {
            const name = property.computed ? undefined : keyNameOf(property.key);
            if (name === undefined)
              return yield* fail(site, `declares a ${property.kind}ter under a name it cannot see`);
            const kind: "get" | "set" = property.kind;
            (pending[name] ??= {})[kind] = {
              _tag: "Fn",
              node: property.value,
              env,
              effectful: false,
            };
            continue;
          }
          const key = property.computed
            ? yield* evaluate(property.key, env)
            : Value.str(
                property.key.type === "Identifier" ? property.key.name : String(property.key.value),
              );
          if (key._tag !== "Str" && key._tag !== "Num")
            return yield* fail(
              site,
              "writes a property by a key the prover cannot see: it reads an object whose keys the code writes",
            );
          fields[String(key.value)] = yield* evaluate(property.value, env);
        }
        const object = made(Value.obj(fields));
        if (Object.keys(pending).length > 0) accessors.set(object, pending);
        return object;
      }
      case "ArrayExpression": {
        const items: Array<V> = [];
        for (const element of node.elements as ReadonlyArray<Node | null>) {
          if (!element) items.push(Value.undef);
          else if (element.type === "SpreadElement") {
            const spread = yield* iterate(yield* evaluate(element.argument, env), site);
            if (!spread) return yield* fail(site, "spreads a value that is not a known array");
            items.push(...spread);
          } else items.push(yield* evaluate(element, env));
        }
        return made<V>({ _tag: "Arr", items });
      }
      case "AssignmentExpression": {
        if (node.operator === "=") {
          const value = yield* evaluate(node.right, env);
          yield* assign(node.left, value, env, site);
          return value;
        }
        const operator: string = node.operator.slice(0, -1);
        // `note ??= other`, as `note ?? other` is read: one value, and no path each way.
        const waiting =
          operator === "??" && node.left.type === "Identifier" && isPlain(node.right)
            ? yield* unread(node.left, env)
            : undefined;
        const kept = waiting?._tag === "Pending" ? Symbolic.keep(waiting, current.run) : undefined;
        const fallback = kept && !kept.option ? yield* tried(evaluate(node.right, env)) : undefined;
        const merged = kept && fallback ? oneOf(kept.present, kept.value, fallback) : undefined;
        if (merged) {
          yield* assign(node.left, merged, env, site);
          return merged;
        }
        const before = yield* evaluate(node.left, env);
        let value: V;
        if (operator === "??" && before._tag === "Applied")
          return yield* fail(site, inside("uses ??= on", before)!);
        if (operator === "??")
          value =
            before._tag === "Null" || before._tag === "Undef"
              ? yield* evaluate(node.right, env)
              : before;
        else if (operator === "||" || operator === "&&")
          value =
            (yield* decide(before, site)) === (operator === "&&")
              ? yield* evaluate(node.right, env)
              : before;
        else if (["+", "-", "*", "/", "%"].includes(operator))
          value = yield* arithmetic(operator, before, yield* evaluate(node.right, env), site);
        else {
          // The rest of the language's operators that assign: `**=` and the bitwise ones.
          value = yield* beyond(operator, before, yield* evaluate(node.right, env), site)!;
        }
        yield* assign(node.left, value, env, site);
        return value;
      }
      case "UpdateExpression": {
        const before = yield* evaluate(node.argument, env);
        const after = yield* arithmetic(
          node.operator === "++" ? "+" : "-",
          before,
          Value.isBig(before) ? { _tag: "Big", value: 1n } : Value.num(1),
          site,
        );
        yield* assign(node.argument, after, env, site);
        return node.prefix ? after : before;
      }
      default:
        // `this`, `await`, `import()` and `import.meta` are not a function of the arguments.
        return yield* Value.notTranslated(
          site,
          `uses a ${node.type}, which the prover does not read`,
          ["ThisExpression", "AwaitExpression", "ImportExpression", "MetaProperty"].includes(
            node.type,
          ),
        );
    }
  });

  /** Run statements in order. The result is what they returned, or `undefined` when they did not. */
  const execute: (statements: ReadonlyArray<Node>, env: Env) => Eval<V | undefined> =
    Effect.fnUntraced(function* (statements: ReadonlyArray<Node>, given: Env) {
      // A label names the one statement it is written on, and nothing inside it.
      const label = given.label;
      const env: Env = label === undefined ? given : { ...given, label: undefined };
      // A function a block declares is there from the block's first line.
      for (const statement of statements)
        if (statement.type === "FunctionDeclaration" && !env.scope.variables.has(statement.id.name))
          env.scope.variables.set(statement.id.name, {
            _tag: "Fn",
            node: statement,
            env,
            effectful: false,
          });
      for (const statement of statements) {
        const site: Site = { module: env.module, node: statement };
        switch (statement.type) {
          case "VariableDeclaration":
            for (const declarator of statement.declarations as ReadonlyArray<Node>) {
              yield* bind(
                declarator.id,
                // `const note = command.note`: the name is given the field, and its first use looks at it.
                !declarator.init
                  ? Value.undef
                  : declarator.id.type === "Identifier"
                    ? yield* unread(declarator.init, env)
                    : yield* evaluate(declarator.init, env),
                env.scope,
                env,
              );
            }
            break;
          case "ExpressionStatement":
            yield* evaluate(statement.expression, env);
            break;
          case "ReturnStatement":
            return statement.argument ? yield* evaluate(statement.argument, env) : Value.undef;
          case "BlockStatement": {
            const returned = yield* execute(statement.body, { ...env, scope: child(env.scope) });
            if (returned) return returned;
            break;
          }
          case "IfStatement": {
            const branch: Node | null = (yield* decide(yield* evaluate(statement.test, env), site))
              ? statement.consequent
              : statement.alternate;
            if (branch) {
              const returned = yield* execute([branch], { ...env, scope: child(env.scope) });
              if (returned) return returned;
            }
            break;
          }
          case "SwitchStatement": {
            const subject = yield* evaluate(statement.discriminant, env);
            const cases = statement.cases as ReadonlyArray<Node>;
            let at = -1;
            for (const [index, entry] of cases.entries()) {
              if (!entry.test) continue;
              const equal = sameAs(subject, yield* evaluate(entry.test, env));
              if (equal === undefined)
                return yield* fail(
                  site,
                  inside("switches on", subject) ?? "switches on a value the prover does not model",
                );
              if (typeof equal === "boolean" ? equal : yield* branch(equal)) {
                at = index;
                break;
              }
            }
            if (at < 0) at = cases.findIndex((entry) => !entry.test);
            if (at < 0) break;
            // A case without a `break` runs on into the next.
            const body = cases
              .slice(at)
              .flatMap((entry) => entry.consequent as ReadonlyArray<Node>);
            const returned = yield* execute(body, { ...env, scope: child(env.scope) });
            if (returned && returned !== BREAK) return returned;
            break;
          }
          case "ThrowStatement":
            return yield* new Value.Rejected({
              rejection: yield* evaluate(statement.argument, env),
              defect: true,
            });
          case "TryStatement": {
            const handler: Node | null = statement.handler;
            const finalizer: Node | null = statement.finalizer;
            /** What is thrown, as code throws: not a failure of an effect the generator yielded. */
            const thrown = (stop: Value.Stop): stop is Value.Rejected =>
              stop._tag === "Rejected" && stop.defect === true && stop.yielded !== true;
            const attempt = execute(statement.block.body, { ...env, scope: child(env.scope) });
            const handled = handler
              ? Effect.catchIf(attempt, thrown, (stop) =>
                  Effect.gen(function* () {
                    const scope = child(env.scope);
                    if (handler.param) yield* bind(handler.param, stop.rejection, scope, env);
                    return yield* execute(handler.body.body, { ...env, scope });
                  }),
                )
              : attempt;
            const ended = yield* handled.pipe(
              Effect.map((returned) => ({ returned, thrown: undefined })),
              // A generator that is left where it stands runs its `finally` on the way out.
              Effect.catchIf(
                (stop): stop is Value.Rejected => thrown(stop) || isLeft(stop),
                (stop) => Effect.succeed({ returned: undefined, thrown: stop }),
              ),
            );
            if (finalizer) {
              // What `finally` returns is what the statement returns, whatever came before.
              const last = yield* execute(finalizer.body, { ...env, scope: child(env.scope) });
              if (last) return last;
            }
            if (ended.thrown) return yield* ended.thrown;
            if (ended.returned) return ended.returned;
            break;
          }
          case "BreakStatement":
            return statement.label ? toLabel("break", statement.label.name) : BREAK;
          case "ContinueStatement":
            return statement.label ? toLabel("continue", statement.label.name) : CONTINUE;
          case "LabeledStatement": {
            const name: string = statement.label.name;
            const returned = yield* execute([statement.body], { ...env, label: name });
            // `break outer` in a block that is no loop leaves the block.
            if (returned && returned !== toLabel("break", name)) return returned;
            break;
          }
          case "DebuggerStatement":
            break;
          case "ClassDeclaration":
            env.scope.variables.set(
              statement.id.name,
              yield* classOf(statement, env, statement.id.name),
            );
            break;
          case "TSEnumDeclaration":
            env.scope.variables.set(statement.id.name, yield* enumOf(statement, env));
            break;
          case "TSModuleDeclaration":
            env.scope.variables.set(spaceName(statement.id), yield* spaceOf(statement, env));
            break;
          case "ForOfStatement":
          case "ForInStatement": {
            // `for await` is written only in an async function, which the prover does not read.
            /* v8 ignore if -- @preserve */
            if (statement.await) return yield* reaches(site, "loops with for await");
            const subject = forced(yield* evaluate(statement.right, env));
            const generator =
              statement.type === "ForOfStatement" ? generators.get(subject) : undefined;
            if (generator) {
              // The generator's body is run, and the loop's body where each value is yielded:
              // a loop that is left stops the generator there.
              const target: Node = statement.left;
              let left: V | undefined;
              yield* through(generator, (item) =>
                Effect.gen(function* () {
                  const scope = child(env.scope);
                  const inner = { ...env, scope };
                  if (target.type === "VariableDeclaration")
                    yield* bind(target.declarations[0].id, item, scope, inner);
                  else yield* assign(target, item, env, site);
                  const returned = yield* turn(statement.body, inner, label);
                  if (returned) left = returned;
                  return returned === undefined;
                }),
              );
              if (left && left !== BREAK) return left;
              break;
            }
            const over =
              statement.type === "ForOfStatement"
                ? yield* iterate(subject, site)
                : subject._tag === "Obj" && !subject.brand
                  ? Object.keys(subject.fields).map(Value.str)
                  : subject._tag === "Arr"
                    ? subject.items.map((_, index) => Value.str(String(index)))
                    : undefined;
            const items = over ? [...over] : undefined;
            if (!items)
              return yield* fail(
                site,
                subject._tag === "Opaque"
                  ? `loops over ${subject.what}, whose items the prover does not know`
                  : "loops over a value whose items the prover does not know",
              );
            const left: Node = statement.left;
            for (const item of items) {
              const scope = child(env.scope);
              const inner = { ...env, scope };
              if (left.type === "VariableDeclaration")
                yield* bind(left.declarations[0].id, item, scope, inner);
              else yield* assign(left, item, env, site);
              const returned = yield* turn(statement.body, inner, label);
              if (returned === BREAK) break;
              if (returned) return returned;
            }
            break;
          }
          case "ForStatement":
          case "WhileStatement":
          case "DoWhileStatement": {
            const inner = { ...env, scope: child(env.scope) };
            const init: Node | null = statement.init ?? null;
            // A declaration gives nothing to return.
            if (init?.type === "VariableDeclaration") {
              yield* execute([init], inner);
            } else if (init) yield* evaluate(init, inner);
            let turns = 0;
            const decided = { turns: 0 };
            let first = statement.type === "DoWhileStatement";
            while (first || (yield* goesOn(statement.test ?? null, inner, site, decided))) {
              first = false;
              if (++turns > MAX_TURNS)
                return yield* fail(site, `loops more than ${MAX_TURNS} times`);
              const returned = yield* turn(
                statement.body,
                { ...inner, scope: child(inner.scope) },
                label,
              );
              if (returned === BREAK) break;
              if (returned) return returned;
              if (statement.update) yield* evaluate(statement.update, inner);
            }
            break;
          }
          case "EmptyStatement":
          case "TSTypeAliasDeclaration":
          case "TSInterfaceDeclaration":
            break;
          case "FunctionDeclaration":
            env.scope.variables.set(statement.id.name, {
              _tag: "Fn",
              node: statement,
              env,
              effectful: false,
            });
            break;
          default:
            return yield* fail(site, `uses a ${statement.type}, which the prover does not read`);
        }
      }
      return undefined;
    });

  return {
    current,
    evaluate,
    call,
    settle,
    branch,
    member,
    decide,
    truth: truthOf,
    moduleEnv,
    id: (value) => (value._tag === "Applied" ? textOf(value) : value),
    surface: {
      ...library.surface,
      arrays: [...Object.keys(arrayOwn), ...Object.keys(arrayMethods), "length"].sort(),
    },
    hooks,
  };
};
