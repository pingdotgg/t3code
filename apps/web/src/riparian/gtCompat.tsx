import { cloneElement, isValidElement, type ReactNode } from "react";
import { rebrandCustomerText, rebrandTranslationCatalog } from "@t3tools/shared/riparianBrand";
import * as UpstreamGT from "gt-react-upstream";

export * from "gt-react-upstream";

function rebrandReactNode(node: ReactNode): ReactNode {
  if (typeof node === "string") {
    return rebrandCustomerText(node);
  }
  if (Array.isArray(node)) {
    let changed = false;
    const mapped = node.map((item: ReactNode) => {
      const next = rebrandReactNode(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? mapped : node;
  }
  if (isValidElement<{ readonly children?: ReactNode }>(node)) {
    const children = node.props.children;
    if (children === undefined) return node;
    const nextChildren = rebrandReactNode(children);
    return nextChildren === children ? node : cloneElement(node, undefined, nextChildren);
  }
  return node;
}

const wrappedTranslators = new WeakMap<Function, Function>();

function wrapStringTranslator<F extends Function>(fn: F): F {
  const existing = wrappedTranslators.get(fn);
  if (existing !== undefined) return existing as F;
  const wrapped = ((...args: ReadonlyArray<unknown>) => {
    const result: unknown = fn.apply(undefined, args);
    return typeof result === "string" ? rebrandCustomerText(result) : result;
  }) as unknown as F;
  wrappedTranslators.set(fn, wrapped);
  return wrapped;
}

export function T(props: Parameters<typeof UpstreamGT.T>[0]) {
  const locale = UpstreamGT.useLocale();
  const defaultLocale = UpstreamGT.useDefaultLocale();
  if (locale !== defaultLocale || props.children === undefined) {
    return <UpstreamGT.T {...props} />;
  }
  return <UpstreamGT.T {...props}>{rebrandReactNode(props.children)}</UpstreamGT.T>;
}
Object.assign(T, { _gtt: (UpstreamGT.T as unknown as { readonly _gtt?: unknown })._gtt });

export function GtInternalTranslateJsx(
  props: Parameters<typeof UpstreamGT.GtInternalTranslateJsx>[0],
) {
  const locale = UpstreamGT.useLocale();
  const defaultLocale = UpstreamGT.useDefaultLocale();
  if (locale !== defaultLocale || props.children === undefined) {
    return <UpstreamGT.GtInternalTranslateJsx {...props} />;
  }
  return (
    <UpstreamGT.GtInternalTranslateJsx {...props}>
      {rebrandReactNode(props.children)}
    </UpstreamGT.GtInternalTranslateJsx>
  );
}
Object.assign(GtInternalTranslateJsx, {
  _gtt: (UpstreamGT.GtInternalTranslateJsx as unknown as { readonly _gtt?: unknown })._gtt,
});

export function useGT(): ReturnType<typeof UpstreamGT.useGT> {
  return wrapStringTranslator(UpstreamGT.useGT());
}

export function useMessages(): ReturnType<typeof UpstreamGT.useMessages> {
  return wrapStringTranslator(UpstreamGT.useMessages());
}

export const getGT: typeof UpstreamGT.getGT = (async (
  ...args: Parameters<typeof UpstreamGT.getGT>
) => wrapStringTranslator(await UpstreamGT.getGT(...args))) as typeof UpstreamGT.getGT;

export const getMessages: typeof UpstreamGT.getMessages = (async (
  ...args: Parameters<typeof UpstreamGT.getMessages>
) => wrapStringTranslator(await UpstreamGT.getMessages(...args))) as typeof UpstreamGT.getMessages;

export function getCurrentMessages(): ReturnType<typeof UpstreamGT.getCurrentMessages> {
  const current = UpstreamGT.getCurrentMessages();
  return current ? wrapStringTranslator(current) : current;
}

export const m: typeof UpstreamGT.m = wrapStringTranslator(UpstreamGT.m);
export const mFallback: typeof UpstreamGT.mFallback = wrapStringTranslator(UpstreamGT.mFallback);

export const initializeGT: typeof UpstreamGT.initializeGT = (config) => {
  const originalLoad = config?.loadTranslations;
  if (!originalLoad) {
    return UpstreamGT.initializeGT(config);
  }
  return UpstreamGT.initializeGT({
    ...config,
    loadTranslations: async (locale) => rebrandTranslationCatalog(await originalLoad(locale)),
  });
};
