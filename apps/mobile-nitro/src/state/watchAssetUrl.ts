import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { type AssetUrlState, assetUrlStateFromResult } from "@t3tools/client-runtime/state/assets";
import type { AssetCreateUrlResult } from "@t3tools/contracts/assets";
import type * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

/**
 * A previously failed query that is actively re-running after reconnecting is still loading,
 * not a fresh connected refusal.
 */
export function liveAssetUrlState(
  state: AssetUrlState,
  connectionPhase: EnvironmentConnectionPhase | undefined,
  waiting: boolean,
): AssetUrlState {
  return state._tag === "Failure" && waiting && connectionPhase === "connected"
    ? { _tag: "Loading" }
    : state;
}

function sameAssetUrlState(a: AssetUrlState, b: AssetUrlState): boolean {
  if (a._tag !== b._tag) return false;
  if (a._tag === "Loading") return true;
  if (a._tag === "Failure" && b._tag === "Failure") return a.reason === b.reason;
  if (a._tag === "Success" && b._tag === "Success") {
    return (
      a.url === b.url &&
      a.expiresAt === b.expiresAt &&
      a.fileRevision === b.fileRevision &&
      a.sourcePath === b.sourcePath &&
      a.mcpAppDocumentProof === b.mcpAppDocumentProof
    );
  }
  return false;
}

/**
 * Watches an asset URL query atom together with its prepared connection and connection phase,
 * re-emitting on phase transitions while deduplicating identical states.
 */
export function watchAssetUrlAtoms(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atom: Atom.Atom<AsyncResult.AsyncResult<AssetCreateUrlResult, unknown>>;
  readonly connectionAtom: Atom.Atom<Option.Option<{ readonly httpBaseUrl: string }>>;
  readonly phaseAtom: Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly onChange: (state: AssetUrlState) => void;
}): () => void {
  const { registry, atom, connectionAtom, phaseAtom, onChange } = input;
  let last:
    | { readonly state: AssetUrlState; readonly phase: EnvironmentConnectionPhase | undefined }
    | undefined;
  const emit = () => {
    const result = registry.get(atom);
    const connection = registry.get(connectionAtom);
    const phase = registry.get(phaseAtom);
    const next = liveAssetUrlState(
      assetUrlStateFromResult(
        result,
        connection._tag === "Some" ? connection.value.httpBaseUrl : null,
      ),
      phase,
      result.waiting,
    );
    if (
      last !== undefined &&
      sameAssetUrlState(last.state, next) &&
      (next._tag === "Success" || last.phase === phase)
    ) {
      return;
    }
    last = { state: next, phase };
    onChange(next);
  };
  const stopUrl = registry.subscribe(atom, emit);
  const stopConnection = registry.subscribe(connectionAtom, emit);
  const stopPhase = registry.subscribe(phaseAtom, emit, { immediate: true });
  return () => {
    stopUrl();
    stopConnection();
    stopPhase();
  };
}
