// Saved requests live in the desktop app's file, keyed by project id like the native panel, and
// reach this page only through the host's bridge for the project it shows. Drafts are bound to an
// owner AND a project, so one project's drafts are never shown, saved or sent under another.
// Without a bridge or a project they stay in memory; auth settings are never saved.
import { parseQueryParamsFromUrl } from "@/lib/utils";
import { createDraft, defaultAuth, type OwnerBucket, useApiPanelStore } from "@/store/apiStore";
import type { ApiRequestDraft, BodyMode, ConnPanelBridgeConfig, KeyValueRow } from "@/types";

const SAVE_DELAY_MS = 300;
const RETRY_DELAYS_MS = [100, 400, 1600, 5000];
// Browsers drop `keepalive` bodies above 64 KiB.
const KEEPALIVE_LIMIT = 60_000;
const UNSAVED_PREFIX = "conn-api-unsaved:";

interface SavedRow {
  readonly id: string;
  readonly name: string;
  readonly value: string;
  readonly enabled: boolean;
}

interface SavedRequest {
  readonly id: string;
  readonly method: string;
  readonly url: string;
  readonly headers: readonly SavedRow[];
  readonly body: string;
  readonly bodyMode?: string;
  readonly params?: readonly SavedRow[];
}

export interface SavedProject {
  readonly requests: readonly SavedRequest[];
  readonly selectedId: string | null;
}

interface Binding {
  readonly ownerKey: string;
  readonly scope: string;
  readonly bridge: ConnPanelBridgeConfig;
}

function isBodyMode(value: unknown): value is BodyMode {
  return value === "none" || value === "json" || value === "raw" || value === "form";
}

function toRow(row: KeyValueRow): SavedRow {
  return { id: row.id, name: row.name, value: row.value, enabled: row.enabled };
}

function toSavedRequest(tab: ApiRequestDraft): SavedRequest {
  return {
    id: tab.id,
    method: tab.method,
    url: tab.url,
    headers: tab.headers.map(toRow),
    body: tab.body,
    bodyMode: tab.bodyMode,
    params: tab.params.map(toRow),
  };
}

function sameRows(a: readonly KeyValueRow[], b: readonly KeyValueRow[]): boolean {
  return (
    a.length === b.length && a.every((row, i) => row.name === b[i].name && row.value === b[i].value)
  );
}

// Saved query rows when they still match the URL (ids kept), else the URL's rows plus the saved
// disabled ones, as the native panel may have edited the URL alone.
function restoreParams(saved: SavedRequest): KeyValueRow[] {
  const fromUrl = parseQueryParamsFromUrl(saved.url);
  const rows = (saved.params ?? []).map((row) => ({ ...row }));
  const enabled = rows.filter((row) => row.enabled);
  const disabled = rows.filter((row) => !row.enabled);
  if (saved.params && sameRows(enabled, fromUrl)) return rows;
  return [...fromUrl, ...disabled];
}

// A record with no body mode (the native panel's, or older) sends its body and headers exactly as
// stored: `raw` adds no Content-Type.
export function fromSavedRequest(saved: SavedRequest): ApiRequestDraft {
  return {
    id: saved.id,
    method: saved.method,
    url: saved.url,
    params: restoreParams(saved),
    headers: saved.headers.map((row) => ({ ...row })),
    bodyMode: isBodyMode(saved.bodyMode) ? saved.bodyMode : "raw",
    body: saved.body,
    auth: defaultAuth(),
  };
}

function seedBucket(): OwnerBucket {
  const first = createDraft();
  return { tabs: [first], activeTabId: first.id };
}

// The untouched first request a new bucket starts with.
function isSeedDraft(tab: ApiRequestDraft): boolean {
  return (
    tab.method === "GET" &&
    tab.url === "" &&
    tab.body === "" &&
    tab.params.length === 0 &&
    tab.auth.type === "none" &&
    tab.headers.length === 2 &&
    tab.headers[0].name === "Accept" &&
    tab.headers[0].value === "application/json" &&
    tab.headers[0].enabled &&
    tab.headers[1].name === "X-Toolbar" &&
    tab.headers[1].value === "1" &&
    tab.headers[1].enabled
  );
}

const pageJson = (tab: ApiRequestDraft) => JSON.stringify(toSavedRequest(tab));

// What one owner's drafts of one project were built from: the file's records exactly as stored
// (legacy rows keep their missing metadata) and, per request id, how this page showed them.
interface Baseline {
  readonly file: SavedProject | null;
  readonly shown: Readonly<Record<string, string>>;
}

const EMPTY_BASELINE: Baseline = { file: null, shown: {} };

function baselineFrom(file: SavedProject | null, tabs: readonly ApiRequestDraft[]): Baseline {
  const ids = new Set((file?.requests ?? []).map((r) => r.id));
  const shown: Record<string, string> = {};
  for (const tab of tabs) if (ids.has(tab.id)) shown[tab.id] = pageJson(tab);
  return { file, shown };
}

const untouched = (tab: ApiRequestDraft, baseline: Baseline) =>
  baseline.shown[tab.id] === pageJson(tab);

function fileRecord(baseline: Baseline, id: string): SavedRequest | undefined {
  return baseline.file?.requests.find((r) => r.id === id);
}

// Tabs that only exist locally and were never touched (a fresh bucket's seed) are not saved.
function savedTabs(bucket: OwnerBucket, baseline: Baseline): ApiRequestDraft[] {
  return bucket.tabs.filter((tab) => !(isSeedDraft(tab) && !fileRecord(baseline, tab.id)));
}

// Whether the user changed anything against the baseline: a row, an added or deleted request,
// or the selection.
function isDirty(bucket: OwnerBucket, baseline: Baseline): boolean {
  const tabs = savedTabs(bucket, baseline);
  const fileIds = (baseline.file?.requests ?? []).map((r) => r.id);
  if (tabs.some((tab) => !untouched(tab, baseline))) return true;
  if (tabs.length !== fileIds.length) return true;
  if (baseline.file === null) return false;
  const selected = bucket.activeTabId;
  return tabs.some((tab) => tab.id === selected) && selected !== (baseline.file.selectedId ?? null);
}

// The payload: untouched rows go out as the exact file record, so the store sees them unchanged
// and keeps whatever another writer saved there since.
function toFileProject(bucket: OwnerBucket, baseline: Baseline): SavedProject {
  const tabs = savedTabs(bucket, baseline);
  return {
    requests: tabs.map((tab) =>
      untouched(tab, baseline)
        ? (fileRecord(baseline, tab.id) ?? toSavedRequest(tab))
        : toSavedRequest(tab),
    ),
    selectedId: tabs.some((tab) => tab.id === bucket.activeTabId)
      ? bucket.activeTabId
      : (tabs[0]?.id ?? null),
  };
}

function fromFileProject(file: SavedProject): OwnerBucket | null {
  const tabs = file.requests.map(fromSavedRequest);
  if (tabs.length === 0) return null;
  const active = tabs.find((tab) => tab.id === file.selectedId)?.id ?? tabs[0].id;
  return { tabs, activeTabId: active };
}

// Folds an acknowledged write into the bucket. Rows the user has not changed since `sent` was
// captured take the file's version (another writer's edit) or go (its delete); rows edited since
// stay dirty. A row an earlier acknowledgement installed after this capture (as `previous` shows
// it) is not a user change either, so queued acknowledgements never leave a false dirty state.
function applyAck(
  bucket: OwnerBucket,
  sentShown: Readonly<Record<string, string>>,
  sentSelected: string | null,
  previous: Baseline,
  merged: SavedProject,
): { bucket: OwnerBucket; baseline: Baseline } {
  const mergedById = new Map(merged.requests.map((r) => [r.id, r]));
  const tabs: ApiRequestDraft[] = [];
  const shown: Record<string, string> = {};
  for (const tab of bucket.tabs) {
    const theirs = mergedById.get(tab.id);
    const json = pageJson(tab);
    const sameAsSent = sentShown[tab.id] === json || previous.shown[tab.id] === json;
    if (!sameAsSent) {
      tabs.push(tab);
      // Edited again after capture: its baseline is what was sent, so it stays dirty.
      if (theirs && sentShown[tab.id] !== undefined) shown[tab.id] = sentShown[tab.id];
      continue;
    }
    if (!theirs) continue;
    const next =
      pageJson(fromSavedRequest(theirs)) === pageJson(tab) ? tab : fromSavedRequest(theirs);
    const kept = next === tab ? tab : { ...next, auth: tab.auth };
    tabs.push(kept);
    shown[kept.id] = pageJson(kept);
  }
  const known = new Set([...bucket.tabs.map((tab) => tab.id), ...Object.keys(sentShown)]);
  for (const theirs of merged.requests) {
    if (known.has(theirs.id)) continue;
    const tab = fromSavedRequest(theirs);
    tabs.push(tab);
    shown[tab.id] = pageJson(tab);
  }
  const keepSelection =
    bucket.activeTabId !== sentSelected &&
    bucket.activeTabId !== (previous.file?.selectedId ?? null);
  const selected =
    keepSelection && tabs.some((tab) => tab.id === bucket.activeTabId)
      ? bucket.activeTabId
      : (tabs.find((tab) => tab.id === merged.selectedId)?.id ?? tabs[0]?.id ?? null);
  const next = tabs.length > 0 ? { tabs, activeTabId: selected } : bucket;
  return { bucket: next, baseline: { file: merged, shown } };
}

function authHeaders(bridge: ConnPanelBridgeConfig): Record<string, string> {
  return { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" };
}

const bindingKey = (ownerKey: string, projectId: string | null) =>
  `${ownerKey}\u0000${projectId ?? ""}`;

function session(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

// One owner+project's unsaved drafts with their baseline, so a reload, a refused save or an
// unreachable read replays the same edits, deletions and selection against the same base.
interface Unsaved {
  readonly baseline: Baseline;
  readonly requests: readonly SavedRequest[];
  readonly selectedId: string | null;
}

function readUnsaved(key: string): Unsaved | null {
  try {
    const raw = session()?.getItem(UNSAVED_PREFIX + key);
    return raw ? (JSON.parse(raw) as Unsaved) : null;
  } catch {
    return null;
  }
}

function writeUnsaved(key: string, value: Unsaved | null): void {
  try {
    if (value === null) session()?.removeItem(UNSAVED_PREFIX + key);
    else session()?.setItem(UNSAVED_PREFIX + key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the edit stays in memory and is retried.
  }
}

// An empty list is a deliberate delete of every request: it restores to a fresh bucket that is
// still dirty against the backup's baseline, so the deletion is replayed.
function restoreUnsaved(unsaved: Unsaved): OwnerBucket {
  const tabs = unsaved.requests.map(fromSavedRequest);
  if (tabs.length === 0) return seedBucket();
  const active = tabs.find((tab) => tab.id === unsaved.selectedId)?.id ?? tabs[0].id;
  return { tabs, activeTabId: active };
}

// The owner bucket's project, as of its last context.
const ownerProject = new Map<string, string | null>();
// Buckets parked when their owner switched to another project.
let parked = new Map<string, OwnerBucket>();
let bindings = new Map<string, Binding>();
let baselines = new Map<string, Baseline>();
let loading = new Set<string>();
let lastSent = new Map<string, string>();
let chains = new Map<string, Promise<void>>();
let pending = new Map<string, ReturnType<typeof setTimeout>>();
let inFlight = new Set<Promise<unknown>>();
let loadGeneration = 0;
let unsubscribe: (() => void) | null = null;
let applying = false;

function track<T>(promise: Promise<T>): Promise<T> {
  inFlight.add(promise);
  void promise.finally(() => inFlight.delete(promise));
  return promise;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function setBucket(ownerKey: string, bucket: OwnerBucket): void {
  applying = true;
  try {
    useApiPanelStore.setState((s) => ({ byOwner: { ...s.byOwner, [ownerKey]: bucket } }));
  } finally {
    applying = false;
  }
}

// The bucket of an owner+project, shown or parked.
function bucketOf(ownerKey: string, projectId: string | null): OwnerBucket | undefined {
  return ownerProject.get(ownerKey) === projectId
    ? useApiPanelStore.getState().byOwner[ownerKey]
    : parked.get(bindingKey(ownerKey, projectId));
}

function storeBucket(ownerKey: string, projectId: string | null, bucket: OwnerBucket): void {
  if (ownerProject.get(ownerKey) === projectId) setBucket(ownerKey, bucket);
  else parked.set(bindingKey(ownerKey, projectId), bucket);
}

// Keeps (or clears) the session copy of an owner+project's drafts while they differ from the file.
function backup(ownerKey: string, projectId: string | null): void {
  if (projectId === null) return;
  const key = bindingKey(ownerKey, projectId);
  const bucket = bucketOf(ownerKey, projectId);
  const baseline = baselines.get(key) ?? EMPTY_BASELINE;
  if (!bucket || !isDirty(bucket, baseline)) {
    writeUnsaved(key, null);
    return;
  }
  const tabs = savedTabs(bucket, baseline);
  writeUnsaved(key, {
    baseline,
    requests: tabs.map(toSavedRequest),
    selectedId: bucket.activeTabId,
  });
}

// Captures this binding's edits with the baseline they were made against, then writes them after
// earlier writes of the same scope. The store applies only what changed against that baseline.
function saveBinding(key: string, keepalive = false): void {
  const timer = pending.get(key);
  if (timer !== undefined) clearTimeout(timer);
  pending.delete(key);
  const binding = bindings.get(key);
  if (!binding) return;
  const { scope, bridge, ownerKey } = binding;
  const bucket = bucketOf(ownerKey, scope);
  const baseline = baselines.get(key) ?? EMPTY_BASELINE;
  if (!bucket || !isDirty(bucket, baseline)) return;
  const project = toFileProject(bucket, baseline);
  const body = JSON.stringify({ scope, base: baseline.file, project });
  if (lastSent.get(key) === body) return;
  lastSent.set(key, body);
  const sentShown: Record<string, string> = {};
  for (const tab of bucket.tabs) sentShown[tab.id] = pageJson(tab);
  const sentSelected = bucket.activeTabId;
  const previous = chains.get(scope) ?? Promise.resolve();
  const next = previous.then(async () => {
    try {
      const res = await fetch(`${bridge.url}/api/requests`, {
        method: "POST",
        headers: authHeaders(bridge),
        body,
        keepalive: keepalive && body.length < KEEPALIVE_LIMIT,
      });
      if (!res.ok) throw new Error(`save refused (${res.status})`);
      const { project: merged } = (await res.json()) as { project?: SavedProject };
      const current = bucketOf(ownerKey, scope);
      if (!merged || !current || bindings.get(key) !== binding) return;
      const previousBaseline = baselines.get(key) ?? EMPTY_BASELINE;
      const acked = applyAck(current, sentShown, sentSelected, previousBaseline, merged);
      baselines.set(key, acked.baseline);
      if (acked.bucket !== current) storeBucket(ownerKey, scope, acked.bucket);
      backup(ownerKey, scope);
    } catch (error) {
      // Kept in memory and in this session's storage; retried on the next edit or load.
      if (lastSent.get(key) === body) lastSent.delete(key);
      console.warn("API Client: could not save requests", error);
    }
  });
  chains.set(scope, next);
  track(next);
}

function scheduleSave(key: string): void {
  const timer = pending.get(key);
  if (timer !== undefined) clearTimeout(timer);
  pending.set(
    key,
    setTimeout(() => saveBinding(key), SAVE_DELAY_MS),
  );
}

// Writes every pending edit now (context switch, page hide).
export function flushSavedRequests(keepalive = false): void {
  for (const key of pending.keys()) saveBinding(key, keepalive);
}

async function fetchProject(
  bridge: ConnPanelBridgeConfig,
  isCurrent: () => boolean,
): Promise<{ scope: string | null; project: SavedProject | null } | null> {
  for (const delay of [0, ...RETRY_DELAYS_MS]) {
    if (delay > 0) await wait(delay);
    if (!isCurrent()) return null;
    try {
      const res = await fetch(`${bridge.url}/api/requests`, { headers: authHeaders(bridge) });
      if (res.ok)
        return (await res.json()) as { scope: string | null; project: SavedProject | null };
      if (res.status === 401 || res.status === 404) return null;
    } catch {
      // Retried below.
    }
  }
  return null;
}

async function loadActive(): Promise<void> {
  const generation = ++loadGeneration;
  const state = useApiPanelStore.getState();
  const ownerKey = state.activeOwnerKey;
  const projectId = state.context.projectId?.trim() || null;
  const bridge = state.bridge;
  if (!bridge || !projectId) return;
  const key = bindingKey(ownerKey, projectId);
  // Drafts a reload, refused save or failed read left behind come back with their own baseline.
  if (!baselines.has(key)) {
    const unsaved = readUnsaved(key);
    if (unsaved) {
      baselines.set(key, unsaved.baseline);
      setBucket(ownerKey, restoreUnsaved(unsaved));
    }
  }
  const isCurrent = () => {
    const now = useApiPanelStore.getState();
    return (
      generation === loadGeneration &&
      now.activeOwnerKey === ownerKey &&
      (now.context.projectId?.trim() || null) === projectId &&
      now.bridge === bridge
    );
  };
  loading.add(key);
  let payload: Awaited<ReturnType<typeof fetchProject>>;
  try {
    payload = await fetchProject(bridge, isCurrent);
  } finally {
    loading.delete(key);
  }
  // A late answer for a context that moved on, or for another project than this page shows.
  if (!payload || !isCurrent() || payload.scope !== projectId) {
    backup(ownerKey, projectId);
    return;
  }
  bindings.set(key, { ownerKey, scope: projectId, bridge });
  const local = useApiPanelStore.getState().byOwner[ownerKey];
  const baseline = baselines.get(key) ?? EMPTY_BASELINE;
  if (local && isDirty(local, baseline)) {
    if (!baseline.file && payload.project) {
      // A first read: the saved requests, in their order, then drafts made while loading.
      const saved = payload.project.requests.map(fromSavedRequest);
      const savedIds = new Set(saved.map((tab) => tab.id));
      const drafts = savedTabs(local, baseline).filter((tab) => !savedIds.has(tab.id));
      const tabs = [...saved, ...drafts];
      const active = drafts.some((tab) => tab.id === local.activeTabId)
        ? local.activeTabId
        : (tabs.find((tab) => tab.id === payload.project?.selectedId)?.id ?? tabs[0]?.id ?? null);
      baselines.set(key, baselineFrom(payload.project, saved));
      setBucket(ownerKey, { tabs, activeTabId: active });
    } else {
      // Edits against this owner's own baseline: the store merges them; the reply brings the rest.
      baselines.set(key, baseline);
    }
    saveBinding(key);
    return;
  }
  const fresh = payload.project ? fromFileProject(payload.project) : null;
  const shown = fresh ?? (local && !baseline.file ? local : seedBucket());
  baselines.set(key, baselineFrom(payload.project, shown.tabs));
  writeUnsaved(key, null);
  if (shown !== local) setBucket(ownerKey, shown);
}

// On a context change: flush the old binding's edits with its own scope, park the owner's bucket
// if it belongs to another project, and show this project's parked bucket or a fresh one.
function switchContext(ownerKey: string, projectId: string | null): void {
  flushSavedRequests();
  const state = useApiPanelStore.getState();
  for (const [key, binding] of bindings) {
    if (binding.bridge !== state.bridge) bindings.delete(key);
  }
  const previousProject = ownerProject.get(ownerKey);
  ownerProject.set(ownerKey, projectId);
  if (previousProject === undefined || previousProject === projectId) return;
  const bucket = state.byOwner[ownerKey];
  if (bucket) parked.set(bindingKey(ownerKey, previousProject), bucket);
  const restore = parked.get(bindingKey(ownerKey, projectId));
  parked.delete(bindingKey(ownerKey, projectId));
  setBucket(ownerKey, restore ?? seedBucket());
}

// Loads the shown project's saved requests and saves edits back, debounced.
export function startSavedRequestsSync(): void {
  if (unsubscribe) return;
  const initial = useApiPanelStore.getState();
  ownerProject.set(initial.activeOwnerKey, initial.context.projectId?.trim() || null);
  unsubscribe = useApiPanelStore.subscribe((state, prev) => {
    if (applying) return;
    const projectId = state.context.projectId?.trim() || null;
    const contextChanged =
      state.activeOwnerKey !== prev.activeOwnerKey ||
      projectId !== (prev.context.projectId?.trim() || null) ||
      state.bridge !== prev.bridge;
    if (contextChanged) {
      switchContext(state.activeOwnerKey, projectId);
      track(loadActive());
      return;
    }
    if (state.byOwner === prev.byOwner) return;
    const owner = state.activeOwnerKey;
    if (state.byOwner[owner] === prev.byOwner[owner]) return;
    const key = bindingKey(owner, projectId);
    backup(owner, projectId);
    if (bindings.has(key)) scheduleSave(key);
    else if (state.bridge && projectId && !loading.has(key)) track(loadActive());
  });
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => flushSavedRequests(true));
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushSavedRequests(true);
    });
  }
  track(loadActive());
}

// Settles pending saves and loads (tests).
export async function savedRequestsIdle(): Promise<void> {
  while (pending.size > 0 || inFlight.size > 0) {
    flushSavedRequests();
    await Promise.allSettled(inFlight);
  }
}

// Forgets bindings and stops syncing (tests).
export function stopSavedRequestsSync(): void {
  unsubscribe?.();
  unsubscribe = null;
  for (const timer of pending.values()) clearTimeout(timer);
  ownerProject.clear();
  parked = new Map();
  bindings = new Map();
  baselines = new Map();
  loading = new Set();
  lastSent = new Map();
  chains = new Map();
  pending = new Map();
  inFlight = new Set();
  loadGeneration += 1;
}
