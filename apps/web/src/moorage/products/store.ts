/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { chooseProductsHome, productEntriesOf } from "@t3tools/client-runtime/moorage-products";
import { createMoorageProductsEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-products";
import { createMoorageWorkEnvironmentAtoms } from "@t3tools/client-runtime/state/moorage-work";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import {
  EnvironmentId,
  type MoorageProductsList,
  type MoorageWorkList,
  type MoorageWorkSummary,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { toastManager } from "~/components/ui/toast";
import { environmentStartingAtom } from "~/components/workflows/useWorkflowEnvironmentIds";
import { environmentCatalog } from "~/connection/catalog";
import { mSource } from "gt-react";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { formatEnvironmentQueryError } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { expectsPrimaryEnvironment } from "~/state/shell";
import { environmentThreadShells } from "~/state/threads";
import {
  ALL_SCOPE,
  findWorkScope,
  productScope,
  type ProductEntry,
  type ProjectEntry,
  type WorkScope,
} from "./data";
import { BROWSER_COPY_KEY, planCopy, readBrowserCopy } from "./browserCopy";
import { repositoryKey, repositoryLabel } from "./repository";

/**
 * Products and Projects live on one server, the same for every app (see MOORAGE.md). This module
 * reads them from there and sends changes there; nothing is kept in the browser but the last
 * answer, for while that server is away.
 */
const productsEnvironment = createMoorageProductsEnvironmentAtoms(connectionAtomRuntime);
/** Work Items, Milestones and Goals, kept on the same server as the Products. */
export const workEnvironment = createMoorageWorkEnvironmentAtoms(connectionAtomRuntime);

const HOME_KEY = "moorage:products:home";
const LAST_PROJECT = "moorage:last-project";

interface Server {
  readonly id: EnvironmentId;
  readonly label: string;
}

export interface ProductsHome {
  /** `starting` until it is known which server keeps them; `none` when no server does. */
  readonly state: "starting" | "none" | "ready";
  readonly server: Server | null;
  readonly connected: boolean;
  /** The home is a dev version, with made-up Work. */
  readonly exampleWork: boolean;
}

const readRemembered = () => {
  const saved = globalThis.localStorage?.getItem(HOME_KEY);
  return saved ? EnvironmentId.make(saved) : null;
};
const rememberedHomeAtom = Atom.make(readRemembered()).pipe(Atom.keepAlive);

const keepsProductsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config === null ? null : config.environment.capabilities.moorageProducts === true;
  }),
);

const exampleWorkAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .moorageExampleWork === true,
  ),
);

const homeAtom = Atom.make((get): ProductsHome => {
  const servers: ReadonlyArray<Server> = [...get(environmentPresentations.presentationsAtom)].map(
    ([id, { entry }]) => ({ id, label: entry.target.label }),
  );
  const primary = get(primaryEnvironmentIdAtom);
  const catalog = get(environmentCatalog.catalogValueAtom);
  const enabled = new Set(enabledEnvironmentIds(catalog));
  const { home, waiting } = chooseProductsHome(
    servers.map(({ id }) => ({
      id,
      keepsProducts: get(keepsProductsAtom(id)),
      starting: enabled.has(id) && get(environmentStartingAtom(id)),
      exampleWork: get(exampleWorkAtom(id)),
    })),
    primary,
    get(rememberedHomeAtom),
  );
  const server = servers.find(({ id }) => id === home);
  if (server)
    return {
      state: "ready",
      server,
      connected: get(environmentPresentations.connectionPhaseAtom(server.id)) === "connected",
      exampleWork: get(exampleWorkAtom(server.id)),
    };
  const starting = !catalog.isReady || (expectsPrimaryEnvironment() && primary === null) || waiting;
  return {
    state: starting ? "starting" : "none",
    server: null,
    connected: false,
    exampleWork: false,
  };
}).pipe(Atom.withLabel("moorage-products-home"));

export interface ProductsState {
  readonly products: ReadonlyArray<ProductEntry>;
  readonly home: ProductsHome;
  /** Nothing to show yet, but there will be: pages wait instead of saying it is gone. */
  readonly loading: boolean;
  /** The Work is not read yet, so a page waits instead of saying there is none. */
  readonly workLoading: boolean;
  /** Why the Work could not be read, when nothing was kept from before. */
  readonly workError: string | null;
  /** The server answered this session, rather than the copy kept from before. */
  readonly fresh: boolean;
  readonly error: string | null;
}

const NONE: ReadonlyArray<ProductEntry> = [];
const NO_WORK = {};
const entriesCache = new WeakMap<
  MoorageProductsList,
  WeakMap<object, ReadonlyArray<ProductEntry>>
>();

/** The same array for the same answers, so a refetch that changed nothing draws nothing again. */
function entriesOf(list: MoorageProductsList, work: MoorageWorkList | null) {
  const byWork = entriesCache.get(list) ?? new WeakMap<object, ReadonlyArray<ProductEntry>>();
  entriesCache.set(list, byWork);
  const known = byWork.get(work ?? NO_WORK);
  if (known) return known;
  const made = productEntriesOf(list.products, work, Date.now());
  byWork.set(work ?? NO_WORK, made);
  return made;
}

/** False for a server from before Work was kept; unknown while it is away, when the kept copy shows. */
const keepsWorkAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    return config === null || config.environment.capabilities.moorageWork === true;
  }),
);

const productsStateAtom = Atom.make((get): ProductsState => {
  const home = get(homeAtom);
  if (home.server === null)
    return {
      products: NONE,
      home,
      loading: home.state === "starting",
      workLoading: home.state === "starting",
      workError: null,
      fresh: false,
      error: null,
    };
  const result = get(productsEnvironment.list({ environmentId: home.server.id, input: {} }));
  const list = Option.getOrNull(AsyncResult.value(result));
  const error =
    result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, mSource) : null;
  // A server from before Work was kept answers without it: its pages show no Work.
  const keepsWork = get(keepsWorkAtom(home.server.id));
  const workResult = keepsWork
    ? get(workEnvironment.list({ environmentId: home.server.id, input: {} }))
    : null;
  const work = workResult === null ? null : Option.getOrNull(AsyncResult.value(workResult));
  // A read that failed with nothing kept from before says why, instead of waiting for ever.
  const workError =
    work === null && workResult?._tag === "Failure"
      ? formatEnvironmentQueryError(workResult.cause, mSource)
      : null;
  const products = list === null ? NONE : entriesOf(list, work);
  const next: ProductsState = {
    products,
    home,
    // A failed first read is no answer either: nothing is gone because the server did not answer.
    loading: list === null,
    workLoading: keepsWork && work === null && workError === null,
    workError,
    fresh: list !== null && !result.waiting && home.connected,
    error,
  };
  const before = Option.getOrNull(get.self<ProductsState>());
  return before !== null &&
    before.products === next.products &&
    before.loading === next.loading &&
    before.workLoading === next.workLoading &&
    before.workError === next.workError &&
    before.fresh === next.fresh &&
    before.error === next.error &&
    before.home.state === home.state &&
    before.home.server?.id === home.server.id &&
    before.home.server.label === home.server.label &&
    before.home.connected === home.connected
    ? before
    : next;
}).pipe(Atom.withLabel("moorage-products"));

export const productsAtom = Atom.make((get) => get(productsStateAtom).products);

const NO_ITEMS: ReadonlyArray<MoorageWorkSummary> = [];

/** The server whose Work the app shows, or null. */
export const workServerAtom = Atom.make((get) => {
  const { server } = get(homeAtom);
  return server !== null && get(keepsWorkAtom(server.id)) ? server.id : null;
});

/** Every item Work keeps, Tasks too, which the Projects' rows leave out. */
export const workItemsAtom = Atom.make((get) => {
  const environmentId = get(workServerAtom);
  if (environmentId === null) return NO_ITEMS;
  const result = get(workEnvironment.list({ environmentId, input: {} }));
  return Option.getOrNull(AsyncResult.value(result))?.items ?? NO_ITEMS;
});

/** How many Work Items a thread holds, by `environmentId\nthreadId`: what reads it redraws only when that changes. */
export const threadWorkCountAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const [environmentId, threadId] = threadKey.split("\n");
    let count = 0;
    for (const product of get(productsAtom))
      for (const project of product.projects)
        for (const row of project.items)
          if (
            row.threads?.some(
              (tie) => tie.environmentId === environmentId && tie.threadId === threadId,
            )
          )
            count += 1;
    return count;
  }),
);

// Products are read on every page, so the list and its live updates stay open for the whole app.
appAtomRegistry.mount(productsStateAtom);
appAtomRegistry.subscribe(
  homeAtom,
  ({ server }) => {
    if (server === null || server.id === readRemembered()) return;
    globalThis.localStorage?.setItem(HOME_KEY, server.id);
    appAtomRegistry.set(rememberedHomeAtom, server.id);
  },
  { immediate: true },
);

const readProductsState = () => appAtomRegistry.get(productsStateAtom);
const readProducts = () => readProductsState().products;

export const useProductsState = () => useAtomValue(productsStateAtom);

export function useProducts(): ReadonlyArray<ProductEntry> {
  return useAtomValue(productsAtom);
}

/** The Project as it is now. */
export function useProject(slug: string): ProjectEntry | undefined {
  return useProducts()
    .flatMap((product) => product.projects)
    .find((project) => project.slug === slug);
}

/** All, a Product or a Project, as its slug names it now. */
export function findScope(slug: string): WorkScope | undefined {
  return findWorkScope(readProducts(), slug);
}

export function useScope(slug: string): WorkScope | undefined {
  return findWorkScope(useProducts(), slug);
}

/**
 * Whether this browser may change Products. While the home is away nobody knows, and a change
 * then says why it waits.
 */
export function useMayChangeProducts(): boolean {
  const { server, connected } = useProductsState().home;
  const allowed = useAtomValue(
    productsEnvironment.changeProject.permissionAtom(server?.id ?? null),
  );
  return !connected || allowed;
}

/** Null when it was kept; otherwise what to tell the person. */
type Problem = string | null;

/** Sends a change to the server that keeps Products (and Work), or says why it can't. */
export async function send<W, A, E>(
  command: AtomCommand<{ readonly environmentId: EnvironmentId; readonly input: W }, A, E>,
  input: W,
): Promise<{ readonly value: A } | { readonly problem: string; readonly error?: unknown }> {
  const { home } = readProductsState();
  if (home.server === null)
    return {
      problem:
        home.state === "starting"
          ? "Still connecting to the server that keeps products."
          : "No server you are connected to keeps products.",
    };
  if (!home.connected)
    return {
      problem: `Products are kept on ${home.server.label}, which is not connected now. Try again when it is back.`,
    };
  const result = await runAtomCommand(
    appAtomRegistry,
    command,
    { environmentId: home.server.id, input },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") return { value: result.value };
  const error = squashAtomCommandFailure(result);
  return {
    error,
    problem:
      (error instanceof Error ? (errorDisplayMessage(error, mSource) ?? error.message) : null) ||
      "It was not kept. Try again in a moment.",
  };
}

/**
 * Waits until the list shows what the server kept, so a page never draws the old value after a
 * change, nor misses a Product that was just added. Gives up after a while: the list follows anyway.
 */
export function untilShown(
  shown: (products: ReadonlyArray<ProductEntry>) => boolean,
): Promise<void> {
  if (shown(readProducts())) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      stop();
      clearTimeout(timer);
      resolve();
    };
    const stop = appAtomRegistry.subscribe(productsStateAtom, ({ products }) => {
      if (shown(products)) done();
    });
    const timer = setTimeout(done, 5_000);
  });
}

const allProjects = (products: ReadonlyArray<ProductEntry>) =>
  products.flatMap((product) => product.projects);

const CHANGED_HINT = " Enter saves yours over it; Escape shows the other.";

/** What a field shows under it when its change was not kept. */
async function saved(
  sent: { readonly problem: string } | object,
  shown: (products: ReadonlyArray<ProductEntry>) => boolean,
): Promise<Problem> {
  if ("problem" in sent)
    return sent.problem.includes("changed somewhere else")
      ? sent.problem + CHANGED_HINT
      : sent.problem;
  await untilShown(shown);
  return null;
}

const projectNamed = (slug: string) =>
  allProjects(readProducts()).find((project) => project.slug === slug);

type ProjectFields = Partial<
  Pick<ProjectEntry, "name" | "repository" | "branch" | "setup" | "checks">
>;

/** `expectedRevision` is the one the change was made from; by default the one shown now. */
export async function updateProject(
  slug: string,
  patch: ProjectFields,
  expectedRevision?: number,
): Promise<Problem> {
  const project = projectNamed(slug);
  if (!project) return "This project was removed somewhere else.";
  const sent = await send(productsEnvironment.changeProject, {
    slug,
    expectedRevision: expectedRevision ?? project.revision,
    ...patch,
  });
  return saved(sent, (products) =>
    allProjects(products).some(
      (entry) => entry.slug === slug && "value" in sent && entry.revision >= sent.value.revision,
    ),
  );
}

export async function updateProduct(
  slug: string,
  patch: { name?: string; areas?: ReadonlyArray<string> },
  expectedRevision?: number,
): Promise<Problem> {
  const product = readProducts().find((entry) => entry.slug === slug);
  if (!product) return "This product was removed somewhere else.";
  const sent = await send(productsEnvironment.changeProduct, {
    slug,
    expectedRevision: expectedRevision ?? product.revision,
    ...patch,
  });
  return saved(sent, (products) =>
    products.some(
      (entry) => entry.slug === slug && "value" in sent && entry.revision >= sent.value.revision,
    ),
  );
}

/** `product` is the Product's name, as the dialog lists them. */
export async function addProject(input: {
  product: string;
  repository: string;
}): Promise<{ readonly slug: string } | { readonly problem: string }> {
  const product = readProducts().find((entry) => entry.name === input.product);
  if (!product) return { problem: "This product was removed somewhere else." };
  const sent = await send(productsEnvironment.addProject, {
    product: product.slug,
    repository: repositoryLabel(input.repository),
  });
  if ("problem" in sent) return sent;
  await untilShown((products) =>
    allProjects(products).some((entry) => entry.slug === sent.value.slug),
  );
  return { slug: sent.value.slug };
}

/** Closes the Work items, lists and Milestones of removed Projects, wherever they were docked. */
function closeTabsOf(slugs: ReadonlySet<string>) {
  const store = useRightPanelStore.getState();
  for (const [threadKey, panel] of Object.entries(store.byThreadKey)) {
    const ref = parseScopedThreadKey(threadKey);
    const ids = panel.surfaces
      .filter((surface) => surface.kind === "moorage" && slugs.has(surface.key.split(":")[0]!))
      .map((surface) => surface.id);
    if (ref !== null && ids.length > 0) store.closeSurfaces(ref, ids);
  }
}

/** `scopes` are the removed Projects' slugs, and the Product's scope when it went too. */
function forget(scopes: ReadonlyArray<string>) {
  // Adding the same repository again must not bring its scope back by itself.
  const last = globalThis.localStorage?.getItem(LAST_PROJECT);
  if (last && scopes.includes(last)) rememberScope(ALL_SCOPE);
  closeTabsOf(new Set(scopes));
}

/** Takes a Project off the list. Its repository, checkouts, threads and artifacts are not touched. */
export async function removeProject(slug: string): Promise<Problem> {
  const project = projectNamed(slug);
  if (!project) return null;
  const sent = await send(productsEnvironment.removeProject, {
    slug,
    expectedRevision: project.revision,
  });
  if ("problem" in sent) return sent.problem;
  forget([project.slug]);
  await untilShown((products) => !allProjects(products).some((entry) => entry.slug === slug));
  return null;
}

/** Takes a Product and its Projects off the list. */
export async function removeProduct(slug: string): Promise<Problem> {
  const product = readProducts().find((entry) => entry.slug === slug);
  if (!product) return null;
  const sent = await send(productsEnvironment.removeProduct, {
    slug,
    expectedRevision: product.revision,
  });
  if ("problem" in sent) return sent.problem;
  forget([productScope(product), ...product.projects.map((project) => project.slug)]);
  await untilShown((products) => !products.some((entry) => entry.slug === slug));
  return null;
}

/**
 * Why a Product can't have this name, or null. Projects name their Product, so two can't share
 * one. The server decides; this says it while you type.
 */
export function productNameProblem(name: string, ownSlug?: string): string | null {
  if (!name) return "Give the product a name.";
  const taken = readProducts().some(
    (product) => product.slug !== ownSlug && product.name.toLowerCase() === name.toLowerCase(),
  );
  return taken ? `There is already a product called ${name}.` : null;
}

/** The Project that already has this repository, however it is written. */
export function projectWithRepository(
  repository: string,
  ownSlug?: string,
): ProjectEntry | undefined {
  const key = repositoryKey(repository);
  return key === null
    ? undefined
    : readProducts()
        .flatMap((product) => product.projects)
        .find((project) => project.slug !== ownSlug && repositoryKey(project.repository) === key);
}

/** Why a Project can't have this repository, or null. */
export function repositoryProblem(repository: string, ownSlug?: string): string | null {
  if (repositoryKey(repository) === null) return "Write it like github.com/owner/repository.";
  const holder = projectWithRepository(repository, ownSlug);
  return holder
    ? `The product ${holder.product} already has this repository, as ${holder.name}.`
    : null;
}

export async function addProduct(
  name: string,
): Promise<{ readonly slug: string } | { readonly problem: string }> {
  const sent = await send(productsEnvironment.addProduct, { name });
  if ("problem" in sent) return sent;
  await untilShown((products) => products.some((entry) => entry.slug === sent.value.slug));
  return { slug: sent.value.slug };
}

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
let copying = false;

/**
 * Copies the Products this browser kept before the server did, once: what came only from the
 * sample list stays behind, and the browser's copy is removed afterwards. A refusal for a name or
 * repository the server already has counts as done; one because the server is away is tried again.
 */
async function copyBrowserProducts({ home, fresh, products }: ProductsState) {
  if (copying || !fresh || home.server === null) return;
  const old = readBrowserCopy();
  if (old === null) return;
  if (!appAtomRegistry.get(productsEnvironment.addProduct.permissionAtom(home.server.id))) return;
  copying = true;
  let madeProducts = 0;
  let madeProjects = 0;
  let again = false;
  const settled = (sent: { readonly problem: string; readonly error?: unknown }) => {
    const tag = (sent.error as { readonly _tag?: string } | undefined)?._tag;
    if (tag !== "MoorageProductRejectedError") again = true;
  };
  for (const { old: product, existing, projects } of planCopy(old, products).products) {
    let slug = existing?.slug;
    if (slug === undefined) {
      const sent = await send(productsEnvironment.addProduct, {
        name: product.name,
        areas: product.areas.filter((area) => area.trim() !== ""),
      });
      if ("problem" in sent) {
        settled(sent);
        continue;
      }
      slug = sent.value.slug;
      madeProducts += 1;
    }
    for (const project of projects) {
      const sent = await send(productsEnvironment.addProject, {
        product: slug,
        repository: project.repository,
        name: project.name,
        branch: project.branch || "main",
        setup: project.setup,
        checks: project.checks,
      });
      if ("problem" in sent) settled(sent);
      else madeProjects += 1;
    }
  }
  copying = false;
  if (again) return;
  globalThis.localStorage?.removeItem(BROWSER_COPY_KEY);
  if (madeProducts + madeProjects > 0)
    toastManager.add({
      type: "success",
      title: `Copied ${plural(madeProducts, "product")} and ${plural(madeProjects, "project")} from this browser to ${home.server.label}.`,
    });
}

appAtomRegistry.subscribe(productsStateAtom, (state) => void copyBrowserProducts(state), {
  immediate: true,
});

const WORK_ON_IT_KEY = "moorage:work-on-it";

/** Drafts Work on it opened, by thread id, and the item each is for. Drafts live in this browser. */
function readWorkOnIt(): Readonly<Record<string, number>> {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(WORK_ON_IT_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function writeWorkOnIt(next: Readonly<Record<string, number>>) {
  if (Object.keys(next).length === 0) globalThis.localStorage?.removeItem(WORK_ON_IT_KEY);
  else globalThis.localStorage?.setItem(WORK_ON_IT_KEY, JSON.stringify(next));
}

/**
 * Ties the item to the draft Work on it opened once its first message makes it a thread, so no
 * app ever shows a thread that does not exist. An empty draft is opened again by the next Work
 * on it, which then takes it over: a draft is tied to one item.
 */
export function tieWhenSent(threadId: ThreadId, number: number) {
  writeWorkOnIt({ ...readWorkOnIt(), [threadId]: number });
  void tieSentDrafts();
}

const tying = new Set<string>();

async function tieSentDrafts() {
  const waiting = readWorkOnIt();
  if (Object.keys(waiting).length === 0) return;
  for (const shell of appAtomRegistry.get(environmentThreadShells.quietThreadShellsAtom)) {
    const number = waiting[shell.id];
    if (number === undefined || tying.has(shell.id)) continue;
    tying.add(shell.id);
    const sent = await send(workEnvironment.tie, {
      number,
      environmentId: shell.environmentId,
      threadId: shell.id,
      how: "worked_on",
    });
    tying.delete(shell.id);
    const tag = "error" in sent ? (sent.error as { readonly _tag?: string })?._tag : undefined;
    // A refusal for an item that is gone ends the wait; one because Work is away is tried again.
    if ("value" in sent || tag === "MoorageWorkNotFoundError") {
      const { [shell.id]: _done, ...rest } = readWorkOnIt();
      writeWorkOnIt(rest);
    }
  }
}

appAtomRegistry.subscribe(
  environmentThreadShells.quietThreadShellsAtom,
  () => void tieSentDrafts(),
);
appAtomRegistry.subscribe(productsStateAtom, () => void tieSentDrafts(), { immediate: true });

/** The scope used last. While the list is still being read, a saved Project counts as there. */
export function lastScopeSlug(): string {
  const saved = globalThis.localStorage?.getItem(LAST_PROJECT);
  return saved && (readProductsState().loading || findScope(saved)) ? saved : ALL_SCOPE;
}

const lastListeners = new Set<() => void>();
const onProductsChange = (listener: () => void) =>
  appAtomRegistry.subscribe(productsStateAtom, listener);

/** Runs `listener` when the scope or the Projects change. */
export function subscribeScope(listener: () => void): () => void {
  lastListeners.add(listener);
  const stop = onProductsChange(listener);
  return () => {
    lastListeners.delete(listener);
    stop();
  };
}

/** The app's current scope, for pages whose address doesn't name one (threads, Pull requests…). */
export function useLastScopeSlug(): string {
  return useSyncExternalStore(subscribeScope, lastScopeSlug, lastScopeSlug);
}

export function rememberScope(slug: string) {
  if (globalThis.localStorage?.getItem(LAST_PROJECT) === slug) return;
  globalThis.localStorage?.setItem(LAST_PROJECT, slug);
  for (const listener of lastListeners) listener();
}
