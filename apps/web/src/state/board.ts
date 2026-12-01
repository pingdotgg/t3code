import { useAtomValue } from "@effect/atom-react";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type BoardCard,
  BoardCardId,
  type BoardListResult,
  type BoardModule,
  type BoardMutation,
  type EnvironmentId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { requestConfirmDialog } from "../confirmDialog";
import { m } from "../i18n/messages";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { readEnvironmentScope } from "./session";

/** A module and the environment that keeps it. */
export interface EnvironmentBoardModule extends BoardModule {
  readonly environmentId: EnvironmentId;
}

/** A card and the environment that keeps it. */
export interface EnvironmentBoardCard extends BoardCard {
  readonly environmentId: EnvironmentId;
}

interface EnvironmentBoard {
  readonly cards: ReadonlyArray<EnvironmentBoardCard>;
  /** Plans an agent proposed that the user has not taken; kept off every other view. */
  readonly drafts: ReadonlyArray<EnvironmentBoardCard>;
  readonly modules: ReadonlyArray<EnvironmentBoardModule>;
  readonly autoFlow: boolean;
  /** The document library's folder on that environment's machine. */
  readonly docsDir: string | null;
  readonly briefEnabled: boolean;
  readonly briefTime: string | null;
  readonly loaded: boolean;
}

const EMPTY_BOARD: EnvironmentBoard = Object.freeze({
  cards: [],
  drafts: [],
  modules: [],
  autoFlow: true,
  docsDir: null,
  briefEnabled: false,
  briefTime: null,
  loaded: false,
});

/** An environment's board; environments without the feature never subscribe. */
const environmentBoardAtomFamily = Atom.family((environmentId: EnvironmentId) => {
  let previousList: BoardListResult | null = null;
  let previous = EMPTY_BOARD;
  return Atom.make((get): EnvironmentBoard => {
    const config = get(environmentServerConfigsAtom).get(environmentId);
    if (config?.environment.capabilities.board !== true) return EMPTY_BOARD;
    const result = get(serverEnvironment.boardLive({ environmentId, input: {} }));
    if (!AsyncResult.isSuccess(result) || result.value === previousList) return previous;
    previousList = result.value;
    const all = result.value.cards.map((card) => ({ ...card, environmentId }));
    previous = {
      cards: all.filter((card) => !card.draft),
      drafts: all.filter((card) => card.draft),
      modules: result.value.modules.map((module) => ({ ...module, environmentId })),
      autoFlow: result.value.autoFlow,
      docsDir: result.value.docsDir,
      briefEnabled: result.value.briefEnabled,
      briefTime: result.value.briefTime,
      loaded: true,
    };
    return previous;
  }).pipe(Atom.withLabel(`web-board:${environmentId}`));
});

/** Environments whose server keeps a board, in connection order. */
const boardEnvironmentIdsAtom = Atom.make((get) => {
  const ids: Array<EnvironmentId> = [];
  for (const [environmentId, config] of get(environmentServerConfigsAtom)) {
    if (config.environment.capabilities.board === true) ids.push(environmentId);
  }
  return ids;
}).pipe(Atom.withLabel("web-board:environments"));

let previousIds: ReadonlyArray<EnvironmentId> = [];
let previousBoards: ReadonlyArray<EnvironmentBoard> = [];
let previousMerged: {
  cards: ReadonlyArray<EnvironmentBoardCard>;
  drafts: ReadonlyArray<EnvironmentBoardCard>;
  modules: ReadonlyArray<EnvironmentBoardModule>;
  environmentIds: ReadonlyArray<EnvironmentId>;
  autoFlow: boolean;
  docsDirs: ReadonlyMap<EnvironmentId, string>;
  briefEnabled: boolean;
  briefTime: string | null;
  loaded: boolean;
} = {
  cards: [],
  drafts: [],
  modules: [],
  environmentIds: [],
  autoFlow: true,
  docsDirs: new Map(),
  briefEnabled: false,
  briefTime: null,
  loaded: false,
};

const boardAtom = Atom.make((get) => {
  const ids = get(boardEnvironmentIdsAtom);
  const boards = ids.map((id) => get(environmentBoardAtomFamily(id)));
  const sameIds = ids.length === previousIds.length && ids.every((id, i) => id === previousIds[i]);
  const sameBoards =
    boards.length === previousBoards.length && boards.every((b, i) => b === previousBoards[i]);
  if (sameIds && sameBoards) return previousMerged;
  previousIds = ids;
  previousBoards = boards;
  previousMerged = {
    cards: boards.flatMap((board) => board.cards),
    drafts: boards.flatMap((board) => board.drafts),
    modules: boards.flatMap((board) => board.modules),
    environmentIds: ids,
    // The switch is per server; the first one speaks for the board.
    autoFlow: boards[0]?.autoFlow ?? true,
    briefEnabled: boards[0]?.briefEnabled ?? false,
    briefTime: boards[0]?.briefTime ?? null,
    docsDirs: new Map(
      ids.flatMap((id, i) => {
        const dir = boards[i]?.docsDir ?? null;
        return dir === null ? [] : [[id, dir] as const];
      }),
    ),
    loaded: boards.length > 0 && boards.every((board) => board.loaded),
  };
  return previousMerged;
}).pipe(Atom.withLabel("web-board:all"));

/** Every connected board's cards, archived ones included. */
export function useBoard() {
  return useAtomValue(boardAtom);
}

export function useBoardSupported(): boolean {
  return useAtomValue(boardEnvironmentIdsAtom).length > 0;
}

export function newBoardCardId() {
  return BoardCardId.make(`card:${randomUUID()}`);
}

/** Runs one board change and toasts on failure; resolves to true when it landed. */
export async function mutateBoard(
  environmentId: EnvironmentId,
  mutation: BoardMutation,
  failureTitle: string,
): Promise<boolean> {
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failureTitle,
        description: m(msg("This connection cannot change the board.")),
      }),
    );
    return false;
  }
  const result: AtomCommandResult<BoardListResult, unknown> = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.mutateBoard,
    { environmentId, input: mutation },
    { label: "board", reportFailure: false },
  );
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    const failure = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failureTitle,
        description: failure instanceof Error ? failure.message : String(failure),
      }),
    );
  }
  return false;
}

/**
 * Deletes a card the way the board does: into the archive, a requirement with its tasks, with a
 * toast that brings it back for ten seconds. Resolves to true when it was archived.
 */
export async function deleteCardWithUndo(card: EnvironmentBoardCard): Promise<boolean> {
  const archived = await mutateBoard(
    card.environmentId,
    { type: "card.archive", cardId: card.id },
    m(msg("Could not delete “{title}”", { title: card.title })),
  );
  if (!archived) return false;
  const toastId = toastManager.add(
    stackedThreadToast({
      type: "success",
      title: m(msg("Deleted “{title}”", { title: card.title })),
      timeout: 10_000,
      actionProps: {
        children: m(msg("Undo")),
        onClick: () => {
          toastManager.close(toastId);
          void mutateBoard(
            card.environmentId,
            { type: "card.restore", cardId: card.id },
            m(msg("Could not restore the card")),
          );
        },
      },
    }),
  );
  return true;
}

/**
 * Deletes an archived card for good, a requirement with all its tasks, once the user confirms.
 * Resolves to true when it is gone.
 */
export async function deleteCardForever(card: EnvironmentBoardCard): Promise<boolean> {
  const { cards, drafts } = readBoard();
  const tasks = [...cards, ...drafts].filter(
    (entry) => entry.environmentId === card.environmentId && entry.parentCardId === card.id,
  ).length;
  const confirmed = await requestConfirmDialog(
    tasks === 0
      ? m(msg("Delete “{title}” for good? This cannot be undone.", { title: card.title }))
      : m(
          msg("Delete “{title}” and its {count} tasks for good? This cannot be undone.", {
            title: card.title,
            count: tasks,
          }),
        ),
    { variant: "destructive" },
  );
  if (confirmed !== true) return false;
  return mutateBoard(
    card.environmentId,
    { type: "card.delete", cardId: card.id },
    m(msg("Could not delete “{title}”", { title: card.title })),
  );
}

/** The merged board, read outside React (menus, commands). */
export function readBoard() {
  return appAtomRegistry.get(boardAtom);
}
