import {
  NavigationContext,
  NavigationRouteContext,
  type ParamListBase,
} from "@react-navigation/native";
import type {
  NativeStackNavigationOptions,
  NativeStackNavigationProp,
} from "@react-navigation/native-stack";
import { isValidElement, use, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  NativeWorkspaceTabActivityContext,
  WorkspaceSlotOptionsContext,
} from "./v5-workspace-context";
import type { ColorValue } from "react-native";

export {
  nativeHeaderScrollEdgeEffects,
  type NativeHeaderScrollEdgeEffects,
  type NativeTopScrollEdgeEffect,
} from "./scrollEdgeEffects";

export type AppNativeStackNavigationOptions = Omit<
  NativeStackNavigationOptions,
  "headerTintColor" | "unstable_headerLeftItems" | "unstable_headerRightItems"
> & {
  readonly nativeContentInsetHorizontally?: boolean;
  readonly headerTintColor?: string | ColorValue;
  readonly unstable_headerCenterItems?: unknown;
  readonly unstable_headerLeftItems?: unknown;
  readonly unstable_headerRightItems?: unknown;
  readonly unstable_headerSubtitle?: unknown;
  readonly unstable_headerToolbarItems?: unknown;
  readonly unstable_navigationItemStyle?: unknown;
  readonly unstable_headerMinimizationBehavior?: unknown;
};

function useNativeStackNavigation(): NativeStackNavigationProp<ParamListBase> | null {
  const navigation = use(NavigationContext);
  return navigation ? (navigation as NativeStackNavigationProp<ParamListBase>) : null;
}

function normalizeScreenOptions(
  options: AppNativeStackNavigationOptions | undefined,
): NativeStackNavigationOptions | undefined {
  if (
    !options ||
    options.headerTintColor === undefined ||
    typeof options.headerTintColor === "string"
  ) {
    return options as NativeStackNavigationOptions | undefined;
  }

  return {
    ...options,
    headerTintColor: String(options.headerTintColor),
  } as NativeStackNavigationOptions;
}

// React tags elements, component types and contexts with `$$typeof`; their other
// fields are React internals. In development an element's `_owner` is a fiber that
// reaches the whole tree, including contexts that hold their default value outside
// render, and React Navigation's NavigationStateContext default throws when read.
function isReactObject(value: object): boolean {
  return "$$typeof" in value;
}

const hasOwn = Object.prototype.hasOwnProperty;
const CYCLE_CHECK_DEPTH = 8;
const cycleA: object[] = [];
const cycleB: object[] = [];

function eqObjects(a: object, b: object, inReactOrVersion: boolean, depth: number): boolean {
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr || bArr) {
    if (!aArr || !bArr || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!eq(a[i], b[i], inReactOrVersion, depth + 1)) return false;
    }
    return true;
  }

  // Ignore mutable native refs when comparing static screen options.
  const aRef = "current" in a;
  const bRef = "current" in b;
  if (aRef || bRef) return aRef && bRef;

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  let countA = 0;
  for (const key in objA) {
    if (!hasOwn.call(objA, key)) continue;
    countA++;
    if (!hasOwn.call(objB, key)) return false;
    if (!eq(objA[key], objB[key], inReactOrVersion, depth + 1)) return false;
  }
  let countB = 0;
  for (const key in objB) {
    if (hasOwn.call(objB, key)) countB++;
  }
  return countA === countB;
}

function eq(a: unknown, b: unknown, inReactOrVersion: boolean, depth: number): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const typeA = typeof a;
  if (typeA !== typeof b) return false;
  if (typeA === "number") return Number.isNaN(a) && Number.isNaN(b);
  if (typeA === "function") {
    if (!inReactOrVersion) return true;
    const fnA = a as (...args: never[]) => unknown;
    const fnB = b as (...args: never[]) => unknown;
    return fnA.name === fnB.name && fnA.length === fnB.length;
  }
  if (typeA !== "object") return false;

  const objA = a as object;
  const objB = b as object;

  const aEl = isValidElement(objA);
  const bEl = isValidElement(objB);
  if (aEl || bEl) {
    if (!aEl || !bEl) return false;
    return (
      objA.type === objB.type &&
      objA.key === objB.key &&
      eq(objA.props, objB.props, true, depth + 1)
    );
  }

  // Non-element React objects (contexts, memo/forwardRef types) compare by identity, checked above.
  if (isReactObject(objA) || isReactObject(objB)) return false;

  if (depth >= CYCLE_CHECK_DEPTH) {
    for (let i = 0; i < cycleA.length; i++) {
      if (cycleA[i] === objA && cycleB[i] === objB) return true;
    }
    cycleA.push(objA);
    cycleB.push(objB);
    const result = eqObjects(objA, objB, inReactOrVersion, depth);
    cycleA.pop();
    cycleB.pop();
    return result;
  }

  return eqObjects(objA, objB, inReactOrVersion, depth);
}

export function optionsEqual(a: unknown, b: unknown, inReactOrVersion: boolean): boolean {
  try {
    return eq(a, b, inReactOrVersion, 0);
  } finally {
    cycleA.length = 0;
    cycleB.length = 0;
  }
}

type OptionFn = (...args: unknown[]) => unknown;

interface FnSlot {
  readonly kind: "slot";
  current: OptionFn;
}

interface FnBranch {
  readonly kind: "branch";
  readonly children: Map<string | number, FnSlot | FnBranch>;
}

function syncArrayChild(
  this: readonly unknown[],
  child: FnSlot | FnBranch,
  key: string | number,
): void {
  if (typeof key === "number" && key < this.length) {
    syncLatestOptionFunctions(this[key], child);
  }
}

function syncRecordChild(
  this: Record<string, unknown>,
  child: FnSlot | FnBranch,
  key: string | number,
): void {
  if (typeof key === "string" && hasOwn.call(this, key)) {
    syncLatestOptionFunctions(this[key], child);
  }
}

function syncLatestOptionFunctions(value: unknown, node: FnSlot | FnBranch): void {
  if (node.kind === "slot") {
    if (typeof value === "function") {
      node.current = value as OptionFn;
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    node.children.forEach(syncArrayChild, value);
    return;
  }
  node.children.forEach(syncRecordChild, value as Record<string, unknown>);
}

function buildStabilizedNode(
  value: unknown,
  ancestors: Set<object>,
): { readonly value: unknown; readonly node: FnSlot | FnBranch | null } {
  if (typeof value === "function") {
    const slot: FnSlot = { kind: "slot", current: value as OptionFn };
    const wrapper: OptionFn = (...args: unknown[]) => slot.current(...args);
    return { value: wrapper, node: slot };
  }
  if (value === null || typeof value !== "object") {
    return { value, node: null };
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return { value, node: null };
    ancestors.add(value);
    let copy: unknown[] | null = null;
    let children: Map<string | number, FnSlot | FnBranch> | null = null;
    for (let i = 0; i < value.length; i++) {
      const entry = value[i];
      const built = buildStabilizedNode(entry, ancestors);
      if (built.node !== null) {
        if (children === null) {
          children = new Map();
          copy = value.slice(0, i);
        }
        children.set(i, built.node);
        copy!.push(built.value);
      } else if (copy !== null) {
        copy.push(entry);
      }
    }
    ancestors.delete(value);
    return children === null
      ? { value, node: null }
      : { value: copy!, node: { kind: "branch", children } };
  }
  if (ancestors.has(value) || "current" in value || isReactObject(value)) {
    return { value, node: null };
  }
  ancestors.add(value);
  const record = value as Record<string, unknown>;
  let copy: Record<string, unknown> | null = null;
  let children: Map<string | number, FnSlot | FnBranch> | null = null;
  for (const key in record) {
    if (!hasOwn.call(record, key)) continue;
    const entry = record[key];
    const built = buildStabilizedNode(entry, ancestors);
    if (built.node !== null) {
      if (children === null) {
        children = new Map();
        copy = {};
        for (const prevKey in record) {
          if (prevKey === key) break;
          if (hasOwn.call(record, prevKey)) {
            copy[prevKey] = record[prevKey];
          }
        }
      }
      children.set(key, built.node);
      copy![key] = built.value;
    } else if (copy !== null) {
      copy[key] = entry;
    }
  }
  ancestors.delete(value);
  return children === null
    ? { value, node: null }
    : { value: copy!, node: { kind: "branch", children } };
}

function buildStabilizedOptions(options: NativeStackNavigationOptions): {
  readonly options: NativeStackNavigationOptions;
  readonly tree: FnBranch | null;
} {
  const built = buildStabilizedNode(options, new Set());
  return {
    options: built.value as NativeStackNavigationOptions,
    tree: built.node !== null && built.node.kind === "branch" ? built.node : null,
  };
}

/**
 * Sets the current screen's options. Inside a workspace tab slot they're kept for that slot, so
 * slots rendering the same route never overwrite each other's header.
 */
export function useScreenOptionsWriter() {
  const navigation = useNativeStackNavigation();
  const setSlotOptions = use(WorkspaceSlotOptionsContext)?.set;
  const routeKey = use(NavigationRouteContext)?.key;
  return useMemo(() => {
    if (setSlotOptions && routeKey !== undefined)
      return (options: NativeStackNavigationOptions) => setSlotOptions(routeKey, options);
    return navigation
      ? (options: NativeStackNavigationOptions) => navigation.setOptions(options)
      : null;
  }, [navigation, routeKey, setSlotOptions]);
}

export function NativeStackScreenOptions(props: {
  readonly options?: AppNativeStackNavigationOptions;
  /** Reapply factories when captured data changes; source equality misses asynchronous menu content. */
  readonly optionsVersion?: unknown;
  readonly listeners?: Record<string, (event: never) => void>;
  readonly name?: string;
}) {
  const navigation = useNativeStackNavigation();
  const setOptions = useScreenOptionsWriter();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const tabActive = tabActivity ? tabActivity.active || tabActivity.headerOnly === true : true;
  const lastAppliedRef = useRef<
    | {
        readonly options: NativeStackNavigationOptions;
        readonly optionsVersion: unknown;
        readonly setOptions: (options: NativeStackNavigationOptions) => void;
      }
    | undefined
  >(undefined);
  const fnTreeRef = useRef<FnBranch | null>(null);

  // Stabilizing records each factory's latest closure, so it runs in the commit
  // phase: a render React discards must not leak its closures into the header.
  // It runs before the tab check so wrappers already installed in an inactive
  // tab's header still call the newest closures.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes stabilized header options to the navigator after commit so discarded renders leave no closures
  useLayoutEffect(() => {
    const normalizedOptions = normalizeScreenOptions(props.options);
    if (normalizedOptions !== undefined && fnTreeRef.current !== null) {
      syncLatestOptionFunctions(normalizedOptions, fnTreeRef.current);
    }
    if (!tabActive) {
      lastAppliedRef.current = undefined;
      return;
    }
    if (!setOptions || !normalizedOptions) {
      return;
    }
    const lastApplied = lastAppliedRef.current;
    if (
      lastApplied !== undefined &&
      lastApplied.setOptions === setOptions &&
      optionsEqual(lastApplied.options, normalizedOptions, false) &&
      optionsEqual(lastApplied.optionsVersion, props.optionsVersion, true)
    ) {
      return;
    }
    // React Navigation keeps a screen's descriptor while its options are shallowly equal, so
    // rebuilding allocates fresh wrappers whenever options or optionsVersion actually changed.
    const { options: stabilizedOptions, tree } = buildStabilizedOptions(normalizedOptions);
    fnTreeRef.current = tree;
    lastAppliedRef.current = {
      options: stabilizedOptions,
      optionsVersion: props.optionsVersion,
      setOptions,
    };
    setOptions(stabilizedOptions);
  }, [setOptions, props.options, props.optionsVersion, tabActive]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes the given listeners to navigator events for the screen's lifetime
  useEffect(() => {
    if (!navigation || !props.listeners) {
      return;
    }
    const subscriptions = Object.entries(props.listeners).map(([eventName, listener]) =>
      navigation.addListener(eventName as never, listener as never),
    );
    return () => {
      for (const unsubscribe of subscriptions) {
        unsubscribe();
      }
    };
  }, [navigation, props.listeners]);

  return null;
}
