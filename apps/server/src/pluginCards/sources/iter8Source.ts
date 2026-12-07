import {
  iter8OpenCardKey,
  parseIter8OpenCardKey,
  PluginCardError,
  type Iter8RoundCardData,
  type PluginCard,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { iter8PageAddress } from "@t3tools/shared/preview";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { discoverIter8Homes } from "../../iter8/iter8Instances.ts";
import { ProcessRunner } from "../../processRunner.ts";
import type {
  PluginCardRef,
  PluginCardSource,
  PluginCardSourceFactory,
  RecognizableCommand,
} from "../core/PluginCardSource.ts";
import { type Iter8Round, readPageCard, readRound, readRoundForNote } from "./iter8Store.ts";
import { commandSegments, invokes, positionals, resolvePath } from "./shared/commandText.ts";
import { makeDirectoryWatcher } from "./shared/directoryWatcher.ts";
import { makeUpdatedAtStamper } from "./shared/updatedAtStamper.ts";

const KIND = "iter8.round";
const DB_FILE = "iter8.db";
const CHANGE_DEBOUNCE = Duration.millis(500);
const DONE_TIMEOUT = Duration.seconds(15);
const DONE_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const ANCHOR_TEXT_LIMIT = 60;
const ROUND_ID = /^R\d+$/;
const NOTE_ID = /^N\d+$/;
const NOTE_KEY_PREFIX = "note:";
const OUTPUT_ROUND = /"roundId"\s*:\s*"(R\d+)"|^Round (R\d+)\b/m;
const NO_FLAG_VALUES: ReadonlySet<string> = new Set();
const decodeOpenedPage = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String })),
);

const HOME_SEPARATOR = "@";
const withHome = (key: string, home: string | null) =>
  home === null ? key : `${key}${HOME_SEPARATOR}${home}`;
const splitHome = (key: string) => {
  const at = key.indexOf(HOME_SEPARATOR);
  return at === -1
    ? { key, home: null }
    : { key: key.slice(0, at), home: key.slice(at + HOME_SEPARATOR.length) };
};
const UNRESOLVABLE_HOME = /[$`~]/u;

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");

const pageOrigin = (round: Iter8Round) => `http://${round.pageId}.localhost:${round.port}`;

const readRoundCard = (dbPath: string, key: string) =>
  key.startsWith(NOTE_KEY_PREFIX)
    ? readRoundForNote(dbPath, key.slice(NOTE_KEY_PREFIX.length))
    : readRound(dbPath, key);

const toCardData = (round: Iter8Round): Iter8RoundCardData => {
  const firstUrl = round.notes.flatMap((note) =>
    note.captureUrl === null ? [] : [note.captureUrl],
  );
  let pagePath: string | null = null;
  for (const url of firstUrl) {
    if (URL.canParse(url)) {
      const parsed = new URL(url);
      pagePath = `${parsed.pathname}${parsed.search}`;
      break;
    }
  }
  return {
    round: Number(round.id.slice(1)),
    page: pageOrigin(round),
    pagePath,
    notes: round.notes.map((note) => ({
      id: note.id,
      text: note.body,
      state: note.open ? "open" : "resolved",
      author: note.author,
      anchor:
        note.anchor === null
          ? null
          : (note.anchor.name ??
            (note.anchor.text === null ? null : note.anchor.text.slice(0, ANCHOR_TEXT_LIMIT))),
    })),
  };
};

export const iter8Source: PluginCardSourceFactory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const iter8Home = environment.ITER8_HOME;
  const defaultHome = path.join(home, ".iter8");

  const watcher = yield* makeDirectoryWatcher({
    debounce: CHANGE_DEBOUNCE,
    accept: (_dir, fileName) => fileName === DB_FILE || fileName === `${DB_FILE}-wal`,
  });
  const stamp = yield* makeUpdatedAtStamper;

  const findInHomes = Effect.fn("PluginCards.iter8.findInHomes")(function* <A>(
    read: (dbPath: string) => Effect.Effect<A | null>,
    only: string | null,
  ) {
    const instances = yield* discoverIter8Homes({ home, iter8Home });
    const stores = yield* Effect.filter(instances, (instance) =>
      fs.exists(instance.dbPath).pipe(Effect.orElseSucceed(() => false)),
    );
    // Keep the missing-store warning limited to the preferred home.
    const candidates = stores.length > 0 ? stores : instances.slice(0, 1);
    for (const instance of instances) yield* watcher.watch(instance.home);
    const wanted =
      only === null ? null : yield* fs.realPath(only).pipe(Effect.orElseSucceed(() => only));
    const found = [];
    for (const instance of candidates) {
      if (wanted !== null && instance.home !== wanted) continue;
      const value = yield* read(instance.dbPath);
      if (value !== null) found.push({ instance, value });
    }
    // Ids repeat across homes, so a hit in several homes cannot be attributed to one.
    return found.length === 1 ? found[0]! : null;
  });

  const recognize = (command: RecognizableCommand): ReadonlyArray<PluginCardRef> => {
    const keys = new Set<string>();
    for (const segment of commandSegments(command.command, command.cwd)) {
      if (!invokes(segment.words, "iter8")) continue;
      const [verb, argument] = positionals(segment.words, NO_FLAG_VALUES);
      const assigned = segment.assignments.get("ITER8_HOME");
      const chosenHome =
        assigned === undefined || assigned === "" || UNRESOLVABLE_HOME.test(assigned)
          ? null
          : resolvePath(segment.cwd, assigned);
      if (verb === "show" && argument !== undefined && ROUND_ID.test(argument)) {
        keys.add(withHome(argument, chosenHome));
      } else if (verb === "done" && argument !== undefined && NOTE_ID.test(argument)) {
        const match = command.output === null ? null : OUTPUT_ROUND.exec(command.output);
        keys.add(withHome(match?.[1] ?? match?.[2] ?? `${NOTE_KEY_PREFIX}${argument}`, chosenHome));
      } else if (verb === "open" && command.output !== null) {
        const json = segment.words.includes("--json")
          ? decodeOpenedPage(command.output)
          : Option.none();
        const url = Option.isSome(json) ? json.value.url.trim() : firstLine(command.output);
        if (url !== undefined && !/\s/u.test(url) && iter8PageAddress(url) !== null) {
          keys.add(iter8OpenCardKey(command.turnItemId, url));
        }
      }
    }
    return [...keys].map((key) => ({ kind: KIND, key }));
  };

  const resolve: PluginCardSource["resolve"] = Effect.fn("PluginCards.iter8.resolve")(
    function* (ref) {
      if (ref.kind !== KIND) return null;
      const opened = parseIter8OpenCardKey(ref.key);
      if (opened !== null) {
        const address = iter8PageAddress(opened.url);
        if (address === null) return null;
        const found = yield* findInHomes(
          (dbPath) => readPageCard(dbPath, address.pageId, address.port),
          null,
        );
        if (found === null) return null;
        const url = new URL(opened.url);
        const data: Iter8RoundCardData = {
          round: found.value.nextRound,
          page: address.origin,
          pagePath: `${url.pathname}${url.search}${url.hash}`,
          notes: found.value.drafts.map((note) => ({
            id: note.id,
            text: note.body,
            state: "open",
            author: note.author.kind === "user" ? "You" : note.author.name,
            anchor: note.anchorLabel,
          })),
        };
        const actions = [] as const;
        const updatedAt = yield* stamp(`${KIND}:${ref.key}`, { actions, data });
        return { kind: KIND, updatedAt, actions, data } as const;
      }

      const target = splitHome(ref.key);
      const found = yield* findInHomes((dbPath) => readRoundCard(dbPath, target.key), target.home);
      if (found === null) return null;
      const data = toCardData(found.value);
      const actions = data.notes.flatMap((note) =>
        note.state === "open"
          ? [
              {
                id: `reply:${note.id}`,
                label: "Reply",
                type: "message",
                message: `Reply to iter8 note ${note.id} in round R${data.round}.`,
              } as const,
              { id: `resolve:${note.id}`, label: "Resolve", type: "command" } as const,
            ]
          : [],
      );
      const updatedAt = yield* stamp(`${KIND}:${ref.key}`, { actions, data });
      return { kind: KIND, updatedAt, actions, data } as const;
    },
  );

  const runAction = Effect.fn("PluginCards.iter8.runAction")(function* (
    card: PluginCard,
    actionId: string,
  ) {
    const noteId = actionId.startsWith("resolve:") ? actionId.slice("resolve:".length) : null;
    const open =
      card.kind === KIND &&
      noteId !== null &&
      NOTE_ID.test(noteId) &&
      card.data.notes.some((note) => note.id === noteId && note.state === "open");
    if (!open) return yield* new PluginCardError({ reason: "unknown-action" });

    const target = splitHome(card.id.slice(KIND.length + 1));
    const found = yield* findInHomes(
      (dbPath) =>
        readRoundCard(dbPath, target.key).pipe(
          Effect.map((round) =>
            round !== null &&
            round.id === `R${card.data.round}` &&
            pageOrigin(round) === card.data.page
              ? round
              : null,
          ),
        ),
      target.home,
    );
    if (found === null) return yield* new PluginCardError({ reason: "unavailable" });
    if (!found.value.notes.some((note) => note.id === noteId && note.open)) {
      return yield* new PluginCardError({ reason: "unknown-action" });
    }

    const runner = yield* ProcessRunner;
    const result = yield* runner
      .run({
        command: "iter8",
        args: ["done", noteId],
        cwd: home,
        timeout: DONE_TIMEOUT,
        maxOutputBytes: DONE_MAX_OUTPUT_BYTES,
        ...(found.instance.home === defaultHome && !iter8Home
          ? {}
          : { env: { ITER8_HOME: found.instance.home } }),
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (result === null || result.code === null) {
      return yield* new PluginCardError({ reason: "unavailable" });
    }
    if (result.code !== 0) {
      const detail = firstLine(result.stderr) ?? firstLine(result.stdout);
      return yield* new PluginCardError({
        reason: "source-failed",
        ...(detail === undefined ? {} : { detail }),
      });
    }
  });

  return {
    id: "iter8",
    recognize,
    resolve,
    changes: watcher.changes,
    runAction,
  } satisfies PluginCardSource;
});
