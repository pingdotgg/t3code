// @effect-diagnostics nodeBuiltinImport:off -- the tests look at the real tree Kin writes, in a fresh temp folder.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe } from "@effect/vitest";
import { KinChatId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { ASK_OWNER, diskMessage, type FilesActor, OUTSIDE_FILES } from "./KinFiles.ts";
import {
  orgId,
  rhea,
  ravi,
  meera,
  kai,
  finance,
  owner,
  ownerByApiKey,
  coOwner,
  member,
  noPlace,
  agent,
  teamAgent,
  key,
  system,
  DAY,
  itemOf,
  batchOf,
  confirm,
  failure,
  setup,
  shown,
  filesTest,
} from "./files.testkit.ts";

const test = filesTest();

describe("KinFiles", () => {
  test("a file opens for its folder's whole team or the owners, never for a named list", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const top = yield* files.list(orgId, owner, {});
      assert.deepStrictEqual(
        top.items.map((item) => [item.name, item.audience]),
        [
          ["Clients", "team"],
          ["Company", "team"],
          ["From mail", "owners"],
          ["Money", "owners"],
          ["Unfiled", "team"],
        ],
      );
      // A teammate with Files sees the team's folders; without the place, nothing at all.
      const mine = yield* files.list(orgId, member, {});
      assert.deepStrictEqual(
        mine.items.map((item) => item.name),
        ["Clients", "Company", "Unfiled"],
      );
      assert.strictEqual((yield* failure(files.list(orgId, noPlace, {}))).reason, "not_found");
      assert.deepStrictEqual(
        (yield* files.list(orgId, coOwner, {})).items.map((item) => item.name),
        top.items.map((item) => item.name),
      );
      // A file's own label keeps it to the owners; clearing it opens it to the folder's team again.
      const company = yield* roleOf("company");
      const bands = yield* upload(owner, company, "Pay bands.txt", "bands");
      assert.strictEqual(bands.audience, "team");
      const labelled = itemOf(yield* files.label(orgId, owner, bands.id, "owners"));
      assert.deepStrictEqual([labelled.audience, labelled.narrower], ["owners", true]);
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: bands.id }))).reason,
        "not_found",
      );
      itemOf(yield* confirm((plan) => files.label(orgId, owner, bands.id, null, plan)));
      assert.strictEqual(
        (yield* files.get(orgId, member, { id: bands.id })).item.name,
        "Pay bands.txt",
      );
      // A shared turn opens only what every person behind it may.
      const both: FilesActor = {
        _tag: "agent",
        agentId: "lead",
        people: [rhea, kai],
        wakeupId: "t",
      };
      assert.strictEqual(
        (yield* failure(files.get(orgId, both, { id: bands.id }))).reason,
        "not_found",
      );
    }));

  test("Money is the owners': a teammate can't list it, open in it, name in it, or tell a file is there", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql } = yield* setup;
      const money = yield* roleOf("money");
      const company = yield* roleOf("company");
      const invoices = yield* roleOf("money.invoices");
      const invoice = yield* upload(owner, invoices, "INV-7 Harbourline.txt", "120.00");
      const missing = "F-99999";
      const reasons = [
        yield* failure(files.list(orgId, member, { folderId: money })),
        yield* failure(files.get(orgId, member, { id: invoice.id })),
        yield* failure(files.get(orgId, member, { id: missing })),
        yield* failure(files.get(orgId, member, { path: "Money/Invoices/INV-7 Harbourline.txt" })),
        yield* failure(files.get(orgId, member, { path: "Money/Nothing here.txt" })),
        yield* failure(files.trash(orgId, member, [invoice.id])),
        yield* failure(files.rename(orgId, member, invoice.id, "x.txt")),
        yield* failure(files.move(orgId, member, [invoice.id], company)),
        yield* failure(files.move(orgId, member, [company], money)),
        yield* failure(files.makeFolder(orgId, member, money, "Mine")),
        yield* failure(files.activity(orgId, member, { folderId: money })),
      ];
      // Every one reads the same as a file that doesn't exist: never "not allowed".
      assert.deepStrictEqual(
        reasons.map((error) => [error.reason, error.message]),
        reasons.map(() => ["not_found", "Avalon Flow couldn't find that file."]),
      );
      assert.deepStrictEqual((yield* files.search(orgId, member, "Harbourline")).hits, []);
      assert.lengthOf((yield* files.search(orgId, owner, "harbourline")).hits, 1);
      // A mention or a link of a Money file and of no file at all look the same to a teammate.
      assert.deepStrictEqual(yield* files.chips(orgId, member, [invoice.id, missing]), [
        { _tag: "locked", id: invoice.id },
        { _tag: "locked", id: missing },
      ]);
      assert.deepStrictEqual((yield* files.list(orgId, member, { view: "recent" })).items, []);
      const activity = yield* files.activity(orgId, member, {});
      assert.isFalse(activity.changes.some((change) => change.item.id === invoice.id));
      // Its bytes don't come for them through the bytes route either.
      assert.isUndefined(yield* files.bytesFor(orgId, member, invoice.id));
      assert.isDefined(yield* files.bytesFor(orgId, coOwner, invoice.id));
      void sql;
    }));

  test("Trash keeps a file 30 days; only time or an owner's own tap deletes it", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql, stateDir } = yield* setup;
      const company = yield* roleOf("company");
      const plan = yield* upload(owner, company, "Plan.txt", "v1");
      itemOf(yield* files.trash(orgId, agent, [plan.id]));
      const trash = yield* files.list(orgId, owner, { view: "trash" });
      assert.deepStrictEqual(
        trash.items.map((item) => [item.name, item.trashed?.daysLeft, item.trashed?.by]),
        [["Plan.txt", 30, { _tag: "agent", agentId: finance }]],
      );
      // Moved into Kin's Trash folder, never deleted.
      const slot = NodePath.join(stateDir, "kin", "files-trash");
      assert.isTrue(
        NodeFS.readdirSync(slot, { recursive: true, encoding: "utf8" }).some((entry) =>
          entry.endsWith("Plan.txt"),
        ),
      );
      // Nobody but an owner's own tap empties it: no agent, key, API key, scheduled path or teammate.
      for (const actor of [agent, key, system, ownerByApiKey, member, teamAgent])
        assert.strictEqual(
          (yield* failure(files.emptyTrash(orgId, actor, 1))).message,
          "Only the owner or a co-owner can do that, from their own Avalon Flow app.",
        );
      // The confirm names the count; a different count changes nothing.
      assert.strictEqual(
        (yield* failure(files.emptyTrash(orgId, coOwner, 2))).reason,
        "invalid_state",
      );
      yield* TestClock.adjust(29 * DAY);
      assert.strictEqual(yield* files.purgeExpired(orgId), 0);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_files WHERE file_id = ${plan.id}`, 1);
      yield* TestClock.adjust(DAY);
      assert.strictEqual(yield* files.purgeExpired(orgId), 1);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_files WHERE file_id = ${plan.id}`, 0);
      // The restore copy outlives its file by the Undo window, then goes with time alone.
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_file_copies`, 1);
      yield* TestClock.adjust(31 * DAY);
      yield* files.purgeExpired(orgId);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_file_copies`, 0);
      // A co-owner's own tap, for the count the confirm named, and it is recorded as theirs.
      const notes = yield* upload(owner, company, "Notes.txt", "n");
      itemOf(yield* files.trash(orgId, member, [notes.id]));
      assert.deepStrictEqual(yield* files.emptyTrash(orgId, coOwner, 1), { removed: 1 });
      assert.lengthOf(
        yield* sql`SELECT 1 FROM kin_file_changes WHERE op = 'purge' AND actor_kind = 'person'
          AND actor_id = ${ravi}`,
        1,
      );
    }));

  test("widening is a person's own tap: an agent, a key, an API key and Kin itself are told to ask the owner", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, widen } = yield* setup;
      const quotes = yield* roleOf("money.quotes");
      const company = yield* roleOf("company");
      const quote = yield* upload(owner, quotes, "Q-3.txt", "quote");
      const board = itemOf(yield* files.makeFolder(orgId, owner, company, "Board"));
      itemOf(yield* files.setAudience(orgId, owner, board.id, "owners"));
      for (const actor of [agent, key, ownerByApiKey, system]) {
        // Marking a folder the team's opens it.
        assert.strictEqual(
          (yield* failure(files.setAudience(orgId, actor, board.id, "team"))).message,
          ASK_OWNER,
        );
        assert.strictEqual(
          (yield* failure(files.move(orgId, actor, [quote.id], company))).message,
          ASK_OWNER,
        );
        assert.strictEqual(
          (yield* failure(files.move(orgId, actor, [quote.id], company, "widen"))).message,
          ASK_OWNER,
        );
        assert.strictEqual(
          (yield* failure(files.copy(orgId, actor, [quote.id], company))).message,
          ASK_OWNER,
        );
      }
      // The person is asked first, with who would gain sight; nothing moves until they choose.
      const asked = yield* files.move(orgId, owner, [quote.id], company);
      assert.deepStrictEqual(shown(asked), {
        _tag: "wider",
        gains: [{ personId: meera, name: "Meera" }],
      });
      assert.strictEqual((yield* files.get(orgId, owner, { id: quote.id })).item.parentId, quotes);
      // An agent may move it while keeping it to the owners: that widens nothing.
      const kept = itemOf(yield* files.move(orgId, agent, [quote.id], company, "keepNarrow"));
      assert.deepStrictEqual(
        [kept.parentId, kept.audience, kept.narrower],
        [company, "owners", true],
      );
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { id: quote.id }))).reason,
        "not_found",
      );
      // Clearing that label is widening again; narrowing is free.
      assert.strictEqual(
        (yield* failure(files.label(orgId, agent, quote.id, null))).message,
        ASK_OWNER,
      );
      itemOf(yield* confirm((plan) => files.label(orgId, owner, quote.id, null, plan)));
      assert.strictEqual((yield* files.get(orgId, member, { id: quote.id })).item.audience, "team");
      itemOf(yield* files.label(orgId, agent, quote.id, "owners"));
      // The owner's own tap, as the person they are: the move goes through when they choose to widen.
      itemOf(yield* confirm((plan) => files.label(orgId, owner, quote.id, null, plan)));
      const back = itemOf(yield* files.move(orgId, owner, [quote.id], quotes));
      assert.strictEqual(back.audience, "owners");
      const widened = itemOf(yield* widen(coOwner, [quote.id], company));
      assert.strictEqual(widened.audience, "team");
    }));

  test("a turn that read outside text may read files and change none", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql } = yield* setup;
      const company = yield* roleOf("company");
      const unfiled = yield* roleOf("unfiled");
      const plan = yield* upload(owner, company, "Plan.txt", "v1");
      const gone = yield* upload(owner, company, "Old.txt", "old");
      itemOf(yield* files.trash(orgId, owner, [gone.id]));
      const moved = batchOf(yield* files.move(orgId, owner, [plan.id], unfiled));
      yield* sql`INSERT INTO kin_wakeup_outside_reads (org_id, wakeup_id, read_at, source)
        VALUES (${orgId}, 'turn-1', 1, 'mail:inbox')`;
      assert.strictEqual((yield* files.get(orgId, agent, { id: plan.id })).item.name, "Plan.txt");
      assert.lengthOf((yield* files.list(orgId, agent, { folderId: unfiled })).items, 1);
      const refusals = [
        yield* failure(files.move(orgId, agent, [plan.id], company)),
        yield* failure(files.copy(orgId, agent, [plan.id], company)),
        yield* failure(files.rename(orgId, agent, plan.id, "New.txt")),
        yield* failure(files.trash(orgId, agent, [plan.id])),
        yield* failure(files.restore(orgId, agent, [gone.id])),
        yield* failure(files.makeFolder(orgId, agent, company, "Inbox")),
        yield* failure(files.undo(orgId, agent, moved)),
        yield* failure(files.label(orgId, agent, plan.id, "owners")),
      ];
      assert.deepStrictEqual(
        refusals.map((error) => error.message),
        refusals.map(() => OUTSIDE_FILES),
      );
      // Another turn of the same agent is not held back.
      const later: FilesActor = { ...agent, wakeupId: "turn-9" } as FilesActor;
      itemOf(yield* files.rename(orgId, later, plan.id, "New.txt"));
    }));

  test("a mention is the id alone, drawn per reader; the sender learns first who can't open it", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, sql } = yield* setup;
      const company = yield* roleOf("company");
      const quotes = yield* roleOf("money.quotes");
      const open = yield* upload(owner, company, "Brief.txt", "brief");
      const secret = yield* upload(owner, quotes, "Termination - Ravi.txt", "x");
      const binned = yield* upload(owner, company, "Draft.txt", "d");
      itemOf(yield* files.trash(orgId, owner, [binned.id]));
      assert.deepStrictEqual(yield* files.chips(orgId, member, [open.id, secret.id, binned.id]), [
        { _tag: "open", id: open.id, name: "Brief.txt", path: "Company", kind: "file" },
        { _tag: "locked", id: secret.id },
        { _tag: "trashed", id: binned.id, name: "Draft.txt", daysLeft: 30, restorable: true },
      ]);
      // A move shows live: the chip follows the file, never its old path.
      itemOf(yield* files.move(orgId, owner, [open.id], yield* roleOf("unfiled")));
      assert.deepStrictEqual((yield* files.chips(orgId, member, [open.id]))[0], {
        _tag: "open",
        id: open.id,
        name: "Brief.txt",
        path: "Unfiled",
        kind: "file",
      });
      // Deleted for good reads as gone to an owner; to a teammate, as any file they can't open.
      itemOf(yield* files.trash(orgId, owner, [secret.id]));
      yield* files.emptyTrash(orgId, owner, 2);
      assert.deepStrictEqual(yield* files.chips(orgId, owner, [secret.id]), [
        { _tag: "gone", id: secret.id },
      ]);
      assert.deepStrictEqual(yield* files.chips(orgId, member, [secret.id]), [
        { _tag: "locked", id: secret.id },
      ]);
      // Before sending: who in the chat can't open it.
      const chatId = KinChatId.make("team");
      yield* sql`INSERT INTO kin_chats (org_id, chat_id, kind, last_seq, created_at)
        VALUES (${orgId}, ${chatId}, 'team_group', 0, '2026-11-01T00:00:00Z')`;
      yield* sql`INSERT INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id,
          role, joined_at)
        VALUES ('m1', ${orgId}, ${chatId}, 'person', ${rhea}, 'owner', '2026-11-01T00:00:00Z'),
          ('m2', ${orgId}, ${chatId}, 'person', ${meera}, 'member', '2026-11-01T00:00:00Z'),
          ('m3', ${orgId}, ${chatId}, 'person', ${kai}, 'member', '2026-11-01T00:00:00Z')`;
      const pay = yield* upload(owner, quotes, "Pay.txt", "p");
      assert.deepStrictEqual(yield* files.reach(orgId, owner, chatId, [open.id, pay.id]), {
        files: [
          { id: open.id, cannotOpen: [{ personId: kai, name: "Kai" }] },
          {
            id: pay.id,
            cannotOpen: [
              { personId: kai, name: "Kai" },
              { personId: meera, name: "Meera" },
            ],
          },
        ],
      });
      // A teammate can't ask about a file they can't open: it reads as missing.
      assert.strictEqual(
        (yield* failure(files.reach(orgId, member, chatId, [pay.id]))).reason,
        "not_found",
      );
    }));

  test("every change says who made it, and Undo puts back exactly what was there", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const unfiled = yield* roleOf("unfiled");
      const plan = yield* upload(member, company, "Plan.txt", "v1");
      const moved = batchOf(yield* files.move(orgId, agent, [plan.id], unfiled));
      const renamed = batchOf(yield* files.rename(orgId, owner, plan.id, "Launch plan.txt"));
      assert.isTrue(NodeFS.existsSync(onDisk("Unfiled", "Launch plan.txt")));
      const lines = (yield* files.activity(orgId, owner, {})).changes.filter(
        (change) => change.item.id === plan.id,
      );
      assert.deepStrictEqual(
        lines.map((change) => [change.op, change.by, change.from?.name, change.to?.name]),
        [
          ["rename", { _tag: "person", personId: rhea }, undefined, "Unfiled"],
          ["move", { _tag: "agent", agentId: finance, for: rhea }, "Company", "Unfiled"],
          ["make", { _tag: "person", personId: meera }, undefined, "Company"],
        ],
      );
      assert.deepStrictEqual(
        (yield* files.activity(orgId, owner, { who: "agents" })).changes.map((change) => change.op),
        ["move"],
      );
      // The rename since stops the move's undo: it can't be put back as it was.
      assert.strictEqual((yield* failure(files.undo(orgId, owner, moved))).reason, "invalid_state");
      itemOf(yield* files.undo(orgId, member, renamed));
      // Anything done since, even undone again, keeps the move from being undone as it was.
      assert.strictEqual((yield* failure(files.undo(orgId, owner, moved))).reason, "invalid_state");
      // A fresh move undone puts back exactly; undone once only; undoing the undo is Redo.
      const again = batchOf(yield* files.move(orgId, agent, [plan.id], company));
      const unmove = yield* files.undo(orgId, owner, again);
      const back = itemOf(unmove);
      assert.deepStrictEqual([back.parentId, back.name], [unfiled, "Plan.txt"]);
      assert.strictEqual(NodeFS.readFileSync(onDisk("Unfiled", "Plan.txt"), "utf8"), "v1");
      assert.isFalse(NodeFS.existsSync(onDisk("Company", "Plan.txt")));
      assert.strictEqual((yield* failure(files.undo(orgId, owner, again))).reason, "invalid_state");
      const redone = itemOf(yield* files.undo(orgId, owner, batchOf(unmove)));
      assert.deepStrictEqual([redone.parentId, redone.name], [company, "Plan.txt"]);
      assert.isTrue(NodeFS.existsSync(onDisk("Company", "Plan.txt")));
      // Trash undone comes back where it was; a made folder undone goes to Trash, never away.
      const binned = batchOf(yield* files.trash(orgId, teamAgent, [plan.id]));
      const restored = itemOf(yield* files.undo(orgId, member, binned));
      assert.deepStrictEqual([restored.parentId, restored.trashed], [company, undefined]);
      const made = batchOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      assert.strictEqual(itemOf(yield* files.undo(orgId, owner, made)).trashed?.daysLeft, 30);
    }));

  test("restore goes back where it was, or to the nearest folder still there, and says which", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      const memo = yield* upload(owner, q4.id, "Memo.txt", "m");
      itemOf(yield* files.trash(orgId, owner, [memo.id]));
      itemOf(yield* files.trash(orgId, owner, [q4.id]));
      const result = yield* files.restore(orgId, owner, [memo.id]);
      assert.deepStrictEqual(result._tag === "changed" ? result.placed : undefined, [
        { id: memo.id, folder: { id: company, name: "Company" }, elsewhere: true },
      ]);
      const twin = yield* upload(owner, company, "Notes.txt", "one");
      itemOf(yield* files.trash(orgId, owner, [twin.id]));
      yield* upload(owner, company, "Notes.txt", "two");
      // Its name stays the one it had; only its name on disk carries its own id beside the other.
      const named = itemOf(yield* files.restore(orgId, owner, [twin.id]));
      assert.strictEqual(named.name, "Notes.txt");
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", `Notes (${twin.id}).txt`), "utf8"),
        "one",
      );
    }));

  test("no call reaches outside the files root: no .., no absolute path, no link out, no name that folds into another", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk, stateDir } = yield* setup;
      const company = yield* roleOf("company");
      yield* upload(owner, company, "Brief.txt", "b");
      for (const path of [
        "../attachments",
        "Company/../Money",
        "/etc/passwd",
        "C:/Windows",
        "\\\\host\\share",
        "Company/./Brief.txt",
        "Company//Brief.txt",
      ])
        assert.strictEqual(
          (yield* failure(files.get(orgId, owner, { path }))).reason,
          "not_found",
          path,
        );
      assert.strictEqual(
        (yield* files.get(orgId, owner, { path: "Company/Brief.txt" })).item.name,
        "Brief.txt",
      );
      for (const name of [
        "..",
        ".",
        "a/b",
        "a\\b",
        "tab\there",
        ".kin-temp",
        " lead",
        "x".repeat(256),
      ])
        assert.strictEqual(
          (yield* failure(files.makeFolder(orgId, owner, company, name))).reason,
          "invalid_state",
          name,
        );
      // People keep the names they give; on disk no two names in a folder fold into one, by
      // case or by how a letter is composed.
      for (const name of ["Café", "café", "CAFÉ", "Cafe\u0301"])
        assert.strictEqual(
          itemOf(yield* files.makeFolder(orgId, owner, company, name)).name,
          name.normalize("NFC"),
        );
      const other = yield* upload(owner, company, "a.txt", "a");
      assert.strictEqual(
        itemOf(yield* files.rename(orgId, owner, other.id, "BRIEF.txt")).name,
        "BRIEF.txt",
      );
      const onDiskNow = NodeFS.readdirSync(onDisk("Company")).map((name) =>
        name.normalize("NFKC").toLowerCase(),
      );
      assert.strictEqual(new Set(onDiskNow).size, onDiskNow.length);
      // A folder on disk that points outside the root is never followed, and the check says so.
      const outside = NodePath.join(stateDir, "elsewhere");
      NodeFS.mkdirSync(outside);
      const linked = itemOf(yield* files.makeFolder(orgId, owner, company, "Linked"));
      NodeFS.rmdirSync(onDisk("Company", "Linked"));
      NodeFS.symlinkSync(outside, onDisk("Company", "Linked"));
      const refused = yield* failure(files.makeFolder(orgId, owner, linked.id, "Inside"));
      assert.match(refused.message, /points outside Files/);
      assert.deepStrictEqual(NodeFS.readdirSync(outside), []);
      const check = yield* files.check(orgId, owner);
      assert.deepStrictEqual(
        check.problems
          .filter((problem) => problem.problem === "link")
          .map((problem) => problem.path),
        ["Company › Linked"],
      );
    }));

  test("a failing disk says what failed and changes nothing; the check finds what disagrees", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk, sql } = yield* setup;
      const company = yield* roleOf("company");
      // Something already on disk where the folder would go: refused, and no row is written.
      NodeFS.writeFileSync(onDisk("Company", "Board"), "not a folder");
      const refused = yield* failure(files.makeFolder(orgId, owner, company, "Board"));
      assert.match(
        refused.message,
        /already on Avalon Flow's computer there, so nothing was changed/,
      );
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_files WHERE name = 'Board'`, 0);
      // Each disk failure is said plainly.
      assert.deepStrictEqual(
        ["ENOSPC", "EACCES", "TIMEOUT"].map((code) => diskMessage({ _tag: "DiskFailure", code })),
        [
          "Avalon Flow's computer is out of space, so nothing was changed. Free some space and try again.",
          "Avalon Flow can't write in that folder on its computer, so nothing was changed.",
          "Avalon Flow's computer didn't finish in time, so this may not have happened. Files checks again and will say.",
        ],
      );
      // Behind Kin's back: a file gone, one changed, one Kin never made.
      yield* upload(owner, company, "Gone.txt", "g");
      const edited = yield* upload(owner, company, "Edited.txt", "e");
      NodeFS.rmSync(onDisk("Company", "Gone.txt"));
      NodeFS.writeFileSync(onDisk("Company", "Edited.txt"), "edited behind Kin's back");
      const check = yield* files.check(orgId, owner);
      assert.deepStrictEqual(
        check.problems.map((problem) => [problem.path, problem.problem]).toSorted(),
        [
          ["Company › Board", "unknown"],
          ["Company › Edited.txt", "changed"],
          ["Company › Gone.txt", "missing"],
        ],
      );
      // Only the owner level reads the check.
      assert.strictEqual((yield* failure(files.check(orgId, member))).reason, "not_allowed");
      // A mention never waits on the disk: the tree can be gone and chips still answer.
      NodeFS.rmSync(files.rootDir(orgId), { recursive: true, force: true });
      assert.strictEqual((yield* files.chips(orgId, member, [edited.id]))[0]!._tag, "open");
    }));

  test("copies a file or a folder as new files, and Undo of a copy puts it in Trash", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload, onDisk } = yield* setup;
      const company = yield* roleOf("company");
      const unfiled = yield* roleOf("unfiled");
      const q4 = itemOf(yield* files.makeFolder(orgId, owner, company, "Q4"));
      yield* upload(owner, q4.id, "Memo.txt", "memo");
      const copied = yield* files.copy(orgId, member, [q4.id], unfiled);
      if (copied._tag !== "changed") throw new Error("copy");
      assert.strictEqual(NodeFS.readFileSync(onDisk("Unfiled", "Q4", "Memo.txt"), "utf8"), "memo");
      const inside = yield* files.list(orgId, member, { folderId: copied.items[0]!.id });
      assert.deepStrictEqual(
        inside.items.map((item) => item.name),
        ["Memo.txt"],
      );
      itemOf(yield* files.undo(orgId, member, copied.batchId));
      assert.isFalse(NodeFS.existsSync(onDisk("Unfiled", "Q4")));
      assert.strictEqual(NodeFS.readFileSync(onDisk("Company", "Q4", "Memo.txt"), "utf8"), "memo");
    }));

  test("mirrors each doc as a file in its home, follows its versions, title and Trash, and never refiles a deleted one", () =>
    Effect.gen(function* () {
      const { files, sql, onDisk, stateDir } = yield* setup;
      yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
        VALUES (${orgId}, 'docs', 'Docs', 'D', 1), (${orgId}, 'clients', 'Clients', 'C', 1)`;
      const record = (
        id: string,
        key: string,
        title: string,
        extra: Record<string, unknown> = {},
      ) =>
        sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, owner_kind, owner_id,
            created_by_kind, origin_key, created_at, updated_at, state, team_shared, party_id,
            fields_json)
          VALUES (${orgId}, ${id}, ${extra["register"] ?? "docs"}, ${key}, ${title}, 'person', ${rhea},
            'person', ${extra["origin"] ?? `seed:${id}`}, 1, 1, ${extra["state"] ?? "open"},
            ${extra["shared"] ?? 0}, ${extra["party"] ?? null}, ${extra["fields"] ?? "{}"})`;
      const version = (id: string, n: number, body: string, file: unknown = null) =>
        sql`INSERT INTO kin_doc_versions (org_id, record_id, version, body_kind, body, title, kind,
            summary, operations_json, actor_kind, actor_id, via, wakeup_id, origin_key, created_at,
            file_json)
          VALUES (${orgId}, ${id}, ${n}, ${file === null ? "markdown" : "file"}, ${body}, 'x',
            ${n === 1 ? "created" : "edited"}, 'Wrote it', '[]', 'agent', 'finance', 'lead', 'w-1',
            ${`seed:${id}:${n}`}, ${Date.UTC(2026, 10, 20)}, ${file === null ? null : JSON.stringify(file)})`;
      yield* record("c1", "C-1", "Harbourline", { register: "clients" });
      yield* record("d1", "D-1", "Launch plan", { fields: '{"home":"company"}', shared: 1 });
      yield* version("d1", 1, "# Launch");
      yield* record("d2", "D-2", "Pricing", { party: "c1" });
      yield* version("d2", 1, "# Prices");
      yield* record("d3", "D-3", "Old notes", { state: "dropped" });
      yield* version("d3", 1, "# Old");
      yield* record("d4", "D-4", "Finance", { origin: "kin-character:finance" });
      yield* version("d4", 1, "# Who Finance is");
      // A mail attachment saved as a doc: already in the store, so its copy is a link, not a copy.
      const attachments = NodePath.join(stateDir, "attachments");
      NodeFS.mkdirSync(attachments, { recursive: true });
      const pdf = "kin-chat-11111111-1111-4111-8111-111111111111-pdf";
      NodeFS.writeFileSync(NodePath.join(attachments, `${pdf}.pdf`), "%PDF-1.4 invented");
      yield* record("d5", "D-5", "Statement", {});
      yield* version("d5", 1, "", {
        source: { kind: "mail", from: "bank@example.com", date: null, untrusted: true },
        attachmentId: pdf,
        name: "Statement Nov.pdf",
        mimeType: "application/pdf",
        bytes: 17,
        sha256: "a".repeat(64),
        pages: null,
        recipe: null,
        inputsHash: "b".repeat(64),
        workerId: "w",
        number: null,
        draft: false,
      });
      // A bill Kin read becomes a file under Money, by the month it came in.
      const photo = "kin-chat-22222222-2222-4222-8222-222222222222-jpg";
      NodeFS.writeFileSync(NodePath.join(attachments, `${photo}.jpg`), "invented jpeg");
      yield* sql`INSERT INTO kin_bill_reads (org_id, sha256, attachment_id, chat_id, message_id, name,
          file_type, mime_type, size_bytes, batch_id, position, agent_id, card_chat_id, widget_id,
          added_by_person_id, added_at, state)
        VALUES (${orgId}, ${"c".repeat(64)}, ${photo}, 'chat', 'm', 'Harbor Cafe.jpg', 'image',
          'image/jpeg', 13, 'b', 0, 'finance', 'chat', 'w', ${meera}, ${Date.UTC(2026, 9, 3)}, 'read')`;
      assert.strictEqual(yield* files.syncDocs(orgId), 0);
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Launch plan.md"), "utf8"),
        "# Launch",
      );
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Clients", "Harbourline", "Pricing.md"), "utf8"),
        "# Prices",
      );
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("From mail", "Statement Nov.pdf"), "utf8"),
        "%PDF-1.4 invented",
      );
      assert.isTrue(
        NodeFS.existsSync(onDisk("Money", "Bills and receipts", "2026-10", "Harbor Cafe.jpg")),
      );
      assert.isFalse(NodeFS.existsSync(onDisk("Unfiled", "Finance.md")), "characters stay out");
      const shared = yield* files.get(orgId, member, { path: "Company/Launch plan.md" });
      assert.deepStrictEqual(shared.item.doc, { key: "D-1" });
      assert.deepStrictEqual(shared.item.changedBy, { _tag: "agent", agentId: finance });
      // Not shared with the team in Docs: the owners' alone in Files too.
      assert.strictEqual(
        (yield* failure(files.get(orgId, member, { path: "Clients/Harbourline/Pricing.md" })))
          .reason,
        "not_found",
      );
      const mail = yield* files.get(orgId, owner, { path: "From mail/Statement Nov.pdf" });
      assert.isTrue(mail.item.untrusted);
      const deleted = (yield* files.list(orgId, owner, { view: "trash" })).items;
      assert.deepStrictEqual(
        deleted.map((item) => [item.name, item.trashed?.daysLeft]),
        [["Old notes.md", 30]],
      );
      // Run again: nothing more is filed or changed.
      const before = yield* sql`SELECT COUNT(*) AS n FROM kin_file_changes`;
      yield* files.syncDocs(orgId);
      assert.deepStrictEqual(yield* sql`SELECT COUNT(*) AS n FROM kin_file_changes`, before);
      // A new version and a new title: the file is rewritten and renamed, by who wrote it.
      yield* sql`UPDATE kin_records SET title = 'Go-live plan' WHERE record_id = 'd1'`;
      yield* version("d1", 2, "# Go live");
      yield* files.syncDoc(orgId, "d1");
      assert.isFalse(NodeFS.existsSync(onDisk("Company", "Launch plan.md")));
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Go-live plan.md"), "utf8"),
        "# Go live",
      );
      const lines = (yield* files.activity(orgId, owner, {})).changes.slice(0, 2);
      assert.deepStrictEqual(
        lines.map((line) => [line.op, line.by]),
        [
          ["rename", { _tag: "agent", agentId: finance }],
          ["write", { _tag: "agent", agentId: finance }],
        ],
      );
      // A Kin document is renamed and deleted in Docs for now, never by its file.
      const id = shared.item.id;
      for (const refused of [
        yield* failure(files.rename(orgId, owner, id, "Other.md")),
        yield* failure(files.trash(orgId, owner, [id])),
      ])
        assert.match(refused.message, /in Docs/);
      // A folder holding one goes to Trash without it: the doc's file stays out, a level up.
      const archive = itemOf(
        yield* files.makeFolder(orgId, owner, shared.item.parentId!, "Archive"),
      );
      itemOf(yield* files.move(orgId, owner, [id], archive.id));
      itemOf(yield* files.trash(orgId, owner, [archive.id]));
      const kept = yield* files.get(orgId, owner, { id });
      assert.deepStrictEqual(
        [kept.item.parentId, kept.item.trashed],
        [shared.item.parentId, undefined],
      );
      // Deleted in Docs: into Trash, then gone after 30 days, and not filed again while deleted.
      yield* sql`UPDATE kin_records SET state = 'dropped' WHERE record_id = 'd1'`;
      yield* files.syncDocs(orgId);
      assert.isFalse(NodeFS.existsSync(onDisk("Company", "Go-live plan.md")));
      yield* TestClock.adjust(31 * DAY);
      assert.strictEqual(
        yield* files.purgeExpired(orgId),
        3,
        "the old doc, this one and the Archive folder",
      );
      yield* files.syncDocs(orgId);
      assert.lengthOf(yield* sql`SELECT 1 FROM kin_files WHERE record_id = 'd1'`, 0);
      // Brought back in Docs: filed again, as it is now.
      yield* sql`UPDATE kin_records SET state = 'open' WHERE record_id = 'd1'`;
      yield* files.syncDocs(orgId);
      assert.strictEqual(
        NodeFS.readFileSync(onDisk("Company", "Go-live plan.md"), "utf8"),
        "# Go live",
      );
    }));
});
