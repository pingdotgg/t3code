// @effect-diagnostics globalDate:off - Fixtures build times relative to a fixed clock.
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  KinAgentId,
  KinOrgId,
  KinPersonId,
  KinRecordId,
  KinRecordKey,
  type KinPartyPage,
  type KinPartyRow,
  type KinProjectPage,
  type KinProjectRow,
} from "@t3tools/contracts";

import {
  kinClientPrivateNote,
  kinProjectPeopleChoices,
  kinNewTaskChoices,
  kinShortFormFold,
  kinWorkDraftAnother,
  kinClientContactLine,
  kinClientPageKeys,
  kinClientPageView,
  kinClientNextList,
  kinClientOwes,
  kinClientCloseDetail,
  kinClientsSearchLabel,
  KIN_CLIENT_PAGE,
  kinProjectsChip,
  kinProjectsQuery,
  kinProjectsSameFilter,
  KIN_PROJECTS_DEFAULT_FILTER,
  kinClientsChosenAtom,
  kinClientsChosenKey,
  kinClientRow,
  kinClientsNothing,
  kinClientsQuery,
  kinClientsShowChoices,
  kinClientsStartFilter,
  kinClientsTabShown,
  kinClientsTabs,
  kinClientsSide,
  kinMineChoices,
  kinMineOpens,
  KIN_CLIENTS_DEFAULT_FILTER,
  kinLastContactLine,
  kinProjectPageView,
  kinProjectPeopleFold,
  kinProjectsEnd,
  kinFormDayText,
  kinProjectsGroupCount,
  kinProjectTasks,
  kinProjectsByClient,
  kinTaskProjectsAllowed,
  kinTouchAt,
  kinTouchNext,
  kinWorkTimeline,
} from "./kinWorkClients.ts";

describe("kinLastContactLine", () => {
  const now = new Date("2026-11-15T10:00:00.000Z");
  it.each([
    [undefined, null],
    [null, "No logged contact yet"],
    ["2026-11-15T08:00:00.000Z", "Last contact today"],
    ["2026-11-13T09:00:00.000Z", "Last contact 2 days ago"],
    ["2026-11-08T10:00:00.000Z", "No logged contact for 7 days"],
    ["2026-09-01T10:00:00.000Z", "No logged contact for 75 days"],
  ] as const)("%s reads %s", (lastAt, line) => {
    expect(kinLastContactLine(lastAt, now)).toBe(line);
  });

  it("counts calendar days, so last night reads yesterday", () => {
    const lastNight = new Date(2026, 10, 14, 23, 0).toISOString();
    expect(kinLastContactLine(lastNight, new Date(2026, 10, 15, 8, 0))).toBe(
      "Last contact yesterday",
    );
  });
});

describe("kinClientContactLine", () => {
  const now = new Date("2026-11-15T10:00:00.000Z");
  const createdAt = "2026-09-30T10:00:00.000Z";
  const day = (iso: string) =>
    new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(new Date(iso));
  const touch = { id: "t", title: "Invoice: INV-3", note: null, when: "", removable: false };
  it.each([
    [undefined, undefined, null],
    // Never "yet" beside the pulse's "46 days": both count from when the client was added.
    [null, undefined, `No contact logged since they were added ${day(createdAt)}, 46 days ago`],
    [
      "2026-11-13T09:00:00.000Z",
      touch,
      `Last contact ${day("2026-11-13T09:00:00.000Z")}, 2 days ago: Invoice: INV-3`,
    ],
  ] as const)("%s reads %s", (lastContactAt, latest, line) => {
    expect(kinClientContactLine({ lastContactAt, createdAt }, latest, now)).toBe(line);
  });
});

describe("kinTouchAt", () => {
  it("is now for today and midday for an earlier day, never ahead", () => {
    const now = new Date(2026, 10, 15, 9);
    expect(kinTouchAt("2026-11-15", now)).toBeUndefined();
    expect(kinTouchAt("2026-11-20", now)).toBeUndefined();
    expect(kinTouchAt("2026-11-14", now)).toBe(new Date(2026, 10, 14, 12).toISOString());
  });
});

describe("kinTouchNext", () => {
  it("leaves a follow-up only with a title, due all day on the day picked", () => {
    expect(kinTouchNext("  ", "2026-11-24")).toBeUndefined();
    expect(kinTouchNext(" Send the pilot outline ", "")).toEqual({
      title: "Send the pilot outline",
    });
    expect(kinTouchNext("Send the pilot outline", "2026-11-24")).toEqual({
      title: "Send the pilot outline",
      dueAt: "2026-11-24",
      dueAllDay: true,
    });
    expect(kinTouchNext("x".repeat(281), "")).toHaveProperty("problem");
  });
});

describe("kinClientRow", () => {
  const now = new Date("2026-11-15T10:00:00.000Z");
  const names = { people: new Map(), agents: new Map(), me: null, zone: "Asia/Kolkata" };
  const row: KinPartyRow = {
    recordId: KinRecordId.make("r-C-1"),
    key: KinRecordKey.make("C-1"),
    name: "Pinecrest Pharmacy",
    kind: "client",
    owner: { _tag: "person", personId: KinPersonId.make("owner") },
    active: true,
    sensitive: false,
    weOwe: 0,
    theyOwe: 0,
    late: 0,
    overdue: 0,
    next: null,
    rev: 1,
  };
  it("counts for whoever runs the company and names only for a teammate", () => {
    expect(kinClientRow({ ...row, lastContactAt: null }, names, now).line).toBe(
      "Nothing open · No logged contact yet",
    );
    // A teammate's row comes without counts, so its zeros aren't "Nothing open".
    expect(kinClientRow(row, names, now).line).toBe("");
  });

  it("says which contact the search found it through", () => {
    const found = kinClientRow({ ...row, lastContactAt: null, contact: "Ola" }, names, now);
    expect(found.line).toBe("Contact: Ola · Nothing open · No logged contact yet");
    expect(found.accessibilityLabel).toContain("Contact: Ola");
    expect(kinClientRow({ ...row, contact: "Ola" }, names, now).line).toBe("Contact: Ola");
  });

  const zoya = KinPersonId.make("zoya");
  const named = { ...names, people: new Map([[zoya, "Zoya"]]) };
  const prospect: KinPartyRow = {
    ...row,
    prospect: true,
    source: "Harbour trade fair",
    owner: { _tag: "person", personId: zoya },
    lastContactAt: null,
  };
  it.each([
    ["a prospect", prospect, named, "Prospect", "Zoya", "No next step · from Harbour trade fair"],
    [
      "your own prospect",
      prospect,
      { ...named, me: zoya },
      "Prospect",
      "",
      "No next step · from Harbour trade fair",
    ],
    [
      "a client with nothing next",
      { ...row, lastContactAt: null },
      names,
      null,
      "Nothing open · No logged contact yet",
      "No next step",
    ],
    [
      "a client that owes money and nothing else",
      { ...row, lastContactAt: null, owed: [{ currency: "INR", minor: 4_720_000 }] },
      names,
      null,
      "₹47,200 owed · No logged contact yet",
      "No next step",
    ],
    // Without counts a row can't know there is no next step; a vendor has none to take.
    ["a teammate's name-only row", row, names, null, "", null],
    [
      "a vendor",
      { ...row, kind: "vendor", lastContactAt: null },
      names,
      null,
      "Vendor · Nothing open",
      null,
    ],
    ["a closed prospect", { ...prospect, active: false }, named, "Prospect", "Zoya · Closed", null],
  ] as const)("%s reads its mark, line and next", (_what, held, who, mark, line, next) => {
    const view = kinClientRow(held, who, now);
    expect([view.mark, view.line, view.next, view.noNext]).toEqual([
      mark,
      line,
      next,
      next?.startsWith("No next step") === true,
    ]);
  });

  it("leads with one urgent fact: red for overdue money, amber past a month without contact", () => {
    const owing = {
      ...row,
      owed: [{ currency: "INR", minor: 24_800_000 }],
      owedOverdue: [{ currency: "INR", minor: 9_600_000 }],
      oldestOverdueDays: 18,
    };
    const red = kinClientRow(owing, names, now);
    expect(red.tone).toBe("bad");
    expect(red.line).toMatch(/96,000 overdue · 18 days$/);
    const quiet = kinClientRow(
      { ...row, lastContactAt: new Date(now.getTime() - 34 * 86_400_000).toISOString() },
      names,
      now,
    );
    expect([quiet.tone, quiet.line.endsWith("Last contact 34 days ago")]).toEqual(["warn", true]);
    expect(kinClientRow(row, names, now).tone).toBeNull();
    // The search box says how many it covers, in the company's own word for clients.
    expect(kinClientsSearchLabel("Search clients", "", 150)).toBe("Search 150 clients");
    expect(kinClientsSearchLabel("Search patients", "", 150)).toBe("Search 150 patients");
    expect(kinClientsSearchLabel("Search clients", "har", 150)).toBe("Search clients");
    expect(kinClientsSearchLabel("Search clients", "", null)).toBe("Search clients");
  });

  it("names the next step it has, late or not, and never says there is none", () => {
    const next = {
      key: KinRecordKey.make("W-4"),
      title: "Send the plan",
      dueAt: null,
      dueAllDay: true,
      late: true,
    };
    expect(kinClientRow({ ...prospect, next }, named, now)).toMatchObject({
      next: "Late: Send the plan",
      noNext: false,
      nextLate: true,
    });
  });
});

describe("the clients list's Show and Looked after by", () => {
  const orgId = KinOrgId.make("invented-org");
  const arjun = { _tag: "person", personId: KinPersonId.make("arjun") } as const;
  it.each([
    ["open", {}],
    ["prospects", { prospect: true }],
    ["clients", { kind: "client" }],
    ["vendors", { kind: "vendor" }],
    ["closed", { active: false }],
  ] as const)("%s asks the host for %o", (show, asked) => {
    expect(kinClientsQuery(orgId, { ...KIN_CLIENTS_DEFAULT_FILTER, show })).toEqual({
      orgId,
      ...asked,
    });
  });

  it("asks for whoever looks after them, and words alongside", () => {
    expect(
      kinClientsQuery(orgId, { show: "prospects", lookedAfter: arjun, text: " Fen " }),
    ).toEqual({ orgId, prospect: true, owner: arjun, text: "Fen" });
    expect(
      kinClientsQuery(orgId, {
        ...KIN_CLIENTS_DEFAULT_FILTER,
        cameFrom: "campaign:P-3",
        tag: "harbour",
      }),
    ).toEqual({ orgId, source: "campaign:P-3", tag: "harbour" });
  });

  it("offers someone who reads names only no choice that tells a prospect from a client", () => {
    expect(kinClientsShowChoices(true).map((one) => one.id)).toEqual([
      "open",
      "prospects",
      "clients",
      "vendors",
      "closed",
    ]);
    expect(kinClientsShowChoices(false).map((one) => one.id)).toEqual(["open", "closed"]);
  });

  it("starts a teammate with Clients on at their own, and everyone else at everyone's", () => {
    const personId = KinPersonId.make("zoya");
    const on = { clients: true } as never;
    expect(kinClientsStartFilter({ access: "member", personId, places: on }).lookedAfter).toEqual({
      _tag: "person",
      personId,
    });
    for (const me of [
      { access: "owner", personId, places: on },
      { access: "co_owner", personId },
      { access: "member", personId, places: { clients: false } as never },
      { access: "member", personId },
    ] as const)
      expect(kinClientsStartFilter(me)).toBe(KIN_CLIENTS_DEFAULT_FILTER);
    expect(kinClientsStartFilter(null)).toBe(KIN_CLIENTS_DEFAULT_FILTER);
  });

  it("says why nothing shows, and offers a prospect where adding one helps", () => {
    const me = KinPersonId.make("zoya");
    const nothing = (filter: Partial<typeof KIN_CLIENTS_DEFAULT_FILTER>) =>
      kinClientsNothing({ ...KIN_CLIENTS_DEFAULT_FILTER, ...filter }, undefined, me);
    expect(nothing({})).toMatchObject({ title: "No clients or prospects yet", offerNew: true });
    expect(nothing({ show: "prospects" })).toMatchObject({ title: "No prospects", offerNew: true });
    expect(nothing({ show: "vendors" })).toMatchObject({ title: "No vendors", offerNew: false });
    expect(nothing({ lookedAfter: { _tag: "person", personId: me } })).toMatchObject({
      title: "You don't look after any yet",
      offerNew: true,
    });
    expect(nothing({ lookedAfter: arjun })).toMatchObject({ offerNew: false });
    expect(
      kinClientsNothing(
        { ...KIN_CLIENTS_DEFAULT_FILTER, lookedAfter: { _tag: "person", personId: me } },
        undefined,
        me,
        "Everyone",
      ).detail,
    ).toBe("Add a prospect, or show Everyone to see the rest.");
  });
});

describe("Mine / Everyone", () => {
  it("opens on the side last chosen; unchosen, on Mine when Mine has something, else Everyone", () => {
    // A brand-new teammate: nothing of theirs, a full company.
    expect(kinMineOpens(null, { n: 0 })).toBe("everyone");
    expect(kinMineOpens(null, { n: 3 })).toBe("mine");
    // A side the person chose holds, an empty Mine included, without waiting for a count.
    expect(kinMineOpens("mine", { n: 0 })).toBe("mine");
    expect(kinMineOpens("mine", { n: 3 })).toBe("mine");
    expect(kinMineOpens("mine", null)).toBe("mine");
    expect(kinMineOpens("everyone", null)).toBe("everyone");
    expect(kinMineOpens("everyone", { n: 3 })).toBe("everyone");
    // Nothing is shown on a guess while Mine's count is unread.
    expect(kinMineOpens(null, null)).toBeNull();
  });

  it("puts each side's count beside it once read, so nothing reads as gone", () => {
    expect(kinMineChoices({ mine: null, everyone: null }).map((one) => one.label)).toEqual([
      "Mine",
      "Everyone",
    ]);
    expect(
      kinMineChoices({ mine: { n: 0 }, everyone: { n: 12, atLeast: true } }).map(
        (one) => one.label,
      ),
    ).toEqual(["Mine · 0", "Everyone · 12+"]);
  });

  it("reads the clients filter's side from who looks after them", () => {
    const zoya = KinPersonId.make("zoya");
    expect(kinClientsSide("anyone", zoya)).toBe("everyone");
    expect(kinClientsSide({ _tag: "person", personId: zoya }, zoya)).toBe("mine");
    expect(kinClientsSide({ _tag: "person", personId: KinPersonId.make("dev") }, zoya)).toBeNull();
    expect(kinClientsSide({ _tag: "person", personId: zoya }, null)).toBeNull();
  });
});

describe("kinClientsChosenAtom", () => {
  it("keeps a person's choice of Anyone for the next time the list opens, and only theirs", () => {
    const registry = AtomRegistry.make();
    const zoya = kinClientsChosenAtom(kinClientsChosenKey("env-1", "zoya"));
    registry.set(zoya, { show: "open", lookedAfter: "anyone" });
    expect(registry.get(kinClientsChosenAtom(kinClientsChosenKey("env-1", "zoya")))).toEqual({
      show: "open",
      lookedAfter: "anyone",
    });
    expect(registry.get(kinClientsChosenAtom(kinClientsChosenKey("env-1", "dev")))).toBeNull();
    expect(registry.get(kinClientsChosenAtom(kinClientsChosenKey("env-2", "zoya")))).toBeNull();
  });
});

describe("the projects list", () => {
  it("narrows to one client when that client's page opens it, and the chip clears it", () => {
    const orgId = KinOrgId.make("org");
    const acme = { key: KinRecordKey.make("C-4"), title: "Acme Freight" };
    const narrowed = { ...KIN_PROJECTS_DEFAULT_FILTER, party: acme };
    expect(kinProjectsQuery(orgId, narrowed)).toEqual({ orgId, state: "open", party: "C-4" });
    expect(kinProjectsChip(narrowed)).toBe("Acme Freight");
    expect(kinProjectsChip({ ...narrowed, view: "done" })).toBe("Done · Acme Freight");
    expect(kinProjectsChip(KIN_PROJECTS_DEFAULT_FILTER)).toBeNull();
    expect(kinProjectsSameFilter(narrowed, KIN_PROJECTS_DEFAULT_FILTER)).toBe(false);
  });
});

describe("kinClientPageView", () => {
  const now = new Date("2026-11-20T10:00:00.000Z");
  const zoya = KinPersonId.make("zoya");
  const names = { people: new Map([[zoya, "Zoya"]]), agents: new Map(), me: null, zone: "UTC" };
  const page = (party: Partial<KinPartyPage["party"]>, can?: KinPartyPage["can"]) =>
    ({
      party: {
        recordId: KinRecordId.make("r-C-7"),
        key: KinRecordKey.make("C-7"),
        name: "Brightwater Clinics",
        kind: "client",
        owner: { _tag: "person", personId: zoya },
        active: true,
        sensitive: false,
        weOwe: 0,
        theyOwe: 0,
        late: 0,
        overdue: 0,
        next: null,
        rev: 1,
        notes: "",
        terms: null,
        address: null,
        gstin: null,
        placeOfSupply: null,
        sensitiveFields: [],
        createdAt: "2026-11-01T10:00:00.000Z",
        updatedAt: "2026-11-01T10:00:00.000Z",
        closedAt: null,
        seq: 1,
        ...party,
      },
      weOwe: { records: [], total: 0 },
      theyOwe: { records: [], total: 0 },
      projects: [],
      contacts: [],
      ...(can === undefined ? {} : { can }),
    }) as unknown as KinPartyPage;

  it("reads Prospect, where it came from and who looks after it", () => {
    const view = kinClientPageView(
      page({ prospect: true, source: "Harbour trade fair", tags: ["clinics"] }),
      names,
      now,
      true,
    );
    expect(view).toMatchObject({
      line: "Prospect · from Harbour trade fair",
      lookedAfter: { name: "Zoya" },
      source: "Harbour trade fair",
      tags: ["clinics"],
      nextStep: { next: null },
    });
    expect(kinClientPageView(page({}), names, now, true).line).toBe("Client");
    // Opened by its link while Clients is off: its record stays editable, nothing new is offered.
    expect(kinClientPageView(page({}), names, now, true).adds).toBe(true);
    const clientsOff = { rev: 3, sections: [{ id: "clients", on: false }] };
    expect(kinClientPageView(page({}), names, now, true, clientsOff)).toMatchObject({
      adds: false,
      can: { edit: true },
    });
  });

  it("folds a client's contacts and projects past ten into one counted row", () => {
    const contact = (n: number) => ({
      key: `CT-${n}`,
      rev: 1,
      name: `Contact ${n}`,
      role: null,
      email: null,
      phone: null,
      emails: [],
      phones: [],
      notes: "",
      active: true,
    });
    const project = (n: number) => ({
      key: `P-${n}`,
      name: `Project ${n}`,
      party: null,
      owner: { _tag: "person", personId: zoya },
      state: "open",
      targetAt: null,
      targetAllDay: false,
      health: null,
      open: 0,
      late: 0,
      sensitive: false,
      sensitiveInherited: false,
    });
    const capped = {
      ...page({}),
      contacts: Array.from({ length: 100 }, (_, n) => contact(n + 1)),
      contactsTotal: 240,
      projects: Array.from({ length: 100 }, (_, n) => project(n + 1)),
      projectsTotal: 130,
    } as unknown as KinPartyPage;
    const view = kinClientPageView(capped, names, now, true);
    expect(view.contacts).toHaveLength(100);
    expect(view.contactsMore).toEqual({ label: "All 240 contacts", shown: 10, list: true });
    expect(view.projects.map((one) => one.key)).toEqual(
      Array.from({ length: 10 }, (_, n) => `P-${n + 1}`),
    );
    expect(view.projectsMore).toBe("All 130 projects");
    // Every contact came, so they unfold here, where each can still be edited.
    const eleven = {
      ...capped,
      contactsTotal: undefined,
      contacts: capped.contacts.slice(0, 11),
      projectsTotal: undefined,
      projects: capped.projects.slice(0, 11),
    } as unknown as KinPartyPage;
    expect(kinClientPageView(eleven, names, now, true)).toMatchObject({
      contactsMore: { label: "All 11 contacts", shown: 10, list: false },
      projectsMore: "All 11 projects",
    });
    expect(kinClientPageView(page({}), names, now, true)).toMatchObject({
      contactsMore: null,
      projectsMore: null,
    });
  });

  it("opens with the soonest thing owed, and a vendor has no Next step row", () => {
    const next = {
      key: KinRecordKey.make("W-38"),
      title: "Send the revised proposal",
      dueAt: "2026-11-18T00:00:00.000Z",
      dueAllDay: true,
      late: true,
    };
    const step = kinClientPageView(page({ next }), names, now, true).nextStep?.next;
    expect(step).toMatchObject({ title: "Send the revised proposal", late: true });
    // No task codes: the line says when, and who has it.
    expect(step?.line).toMatch(/^Was due \S+ \S+ \S+$/);
    expect(step?.line).not.toContain("W-38");
    expect(kinClientPageView(page({ kind: "vendor" }), names, now, true).nextStep).toBeNull();
  });

  it("marks a promise row with where it was made, and reads the contract's dates", () => {
    const record = (key: string, category: string, from?: object) => ({
      recordId: `r-${key}`,
      orgId: "org",
      key,
      title: `Invented ${key}`,
      state: "open",
      waitingOn: null,
      owner: { _tag: "person", personId: zoya },
      category,
      side: "ours",
      dueAt: null,
      dueAllDay: false,
      late: false,
      confirmed: true,
      sensitive: false,
      working: false,
      pullRequest: null,
      rev: 1,
      createdAt: "2026-11-01T10:00:00.000Z",
      updatedAt: "2026-11-01T10:00:00.000Z",
      closedAt: null,
      ...(from === undefined ? {} : { from }),
    });
    const view = kinClientPageView(
      {
        ...page({}),
        weOwe: {
          records: [
            record("W-1", "obligation", { kind: "note", note: "At the site visit" }),
            record("W-2", "task"),
          ],
          total: 2,
        },
        contract: { project: "P-1", renewsOn: "2027-03-01", noticeBy: "2026-12-31" },
      } as unknown as KinPartyPage,
      names,
      now,
      true,
    );
    expect(view.weOwe.rows.map((row) => row.promise)).toEqual([
      { from: "At the site visit", open: null },
      null,
    ]);
    expect(view.contract).toEqual({ text: "Renews 1 Mar · notice by 31 Dec", soon: false });
    expect(kinClientPageView(page({}), names, now, true).contract).toBeNull();
  });

  it("opens short: one Next list of both sides, late, today, waiting on them, then by date", () => {
    const task = (
      key: string,
      side: "ours" | "theirs",
      dueAt: string | null,
      extra: object = {},
    ) => ({
      recordId: `r-${key}`,
      orgId: "org",
      key,
      title: `Invented ${key}`,
      state: "open",
      waitingOn: null,
      owner: { _tag: "person", personId: zoya },
      category: "task",
      side,
      dueAt,
      dueAllDay: true,
      late: false,
      confirmed: true,
      sensitive: false,
      working: false,
      pullRequest: null,
      rev: 1,
      createdAt: "2026-11-10T10:00:00.000Z",
      updatedAt: "2026-11-10T10:00:00.000Z",
      closedAt: null,
      ...extra,
    });
    const both = {
      ...page({}),
      weOwe: {
        records: [
          task("W-1", "ours", "2026-12-04T23:59:59.000Z"),
          task("W-2", "ours", "2026-11-20T23:59:59.000Z"),
          task("W-3", "ours", "2026-11-18T23:59:59.000Z", { late: true }),
          task("W-4", "ours", null),
          task("W-5", "ours", "2026-11-25T23:59:59.000Z"),
        ],
        total: 14,
      },
      theyOwe: {
        records: [
          task("W-6", "theirs", null, { createdAt: "2026-11-16T10:00:00.000Z" }),
          task("W-7", "theirs", null, { createdAt: "2026-11-11T10:00:00.000Z" }),
        ],
        total: 6,
      },
    } as unknown as KinPartyPage;
    const next = kinClientNextList(both, names, now);
    expect(next.rows.map((row) => row.key)).toEqual(["W-3", "W-2", "W-7", "W-6", "W-5"]);
    expect(next.more).toBe("All 20 open tasks");
    // What waits on them says so where a holder would be, and how long ago it was asked.
    expect(next.rows[2]).toMatchObject({
      theirs: true,
      holder: "Waiting on them",
      detail: "asked 9 days ago",
    });
    expect(next.rows[0]).toMatchObject({ theirs: false, holder: "Zoya" });
    // Everything shows when it fits, with no "All" row.
    expect(kinClientNextList(page({}), names, now)).toEqual({ rows: [], total: 0, more: null });
  });

  it("says what a client owes from its own figures, and nothing where Money isn't seen", () => {
    const owing = {
      kind: "client" as const,
      owed: [{ currency: "INR", minor: 24_800_000 }],
      owedOverdue: [{ currency: "INR", minor: 9_600_000 }],
      oldestOverdueDays: 18,
    };
    const owes = kinClientOwes(owing, true);
    expect(owes?.line).toMatch(/^Owes .*2,48,000/);
    expect(owes?.overdue).toMatch(/96,000 overdue by 18 days$/);
    expect(kinClientOwes({ kind: "client" }, true)).toEqual({
      line: "Nothing owed",
      overdue: null,
    });
    expect(kinClientOwes(owing, false)).toBeNull();
    expect(kinClientOwes({ ...owing, kind: "vendor" }, true)).toBeNull();
    // Closing says what stays where; money only to whoever sees it.
    expect(kinClientCloseDetail(owes, owing, 20)).toMatch(
      /^It still owes .*2,48,000, of which .*96,000 is overdue; that stays in Money\. Its 20 open tasks stay in Tasks\. You can reopen it from More\.$/,
    );
    expect(kinClientCloseDetail(null, owing, 1)).toBe(
      "Its 1 open task stays in Tasks. You can reopen it from More.",
    );
  });

  it("counts contacts in one line, and shows fewer projects on the phone", () => {
    expect(KIN_CLIENT_PAGE.contactsSummary(["Kavya Menon", "Asha Rao"], 12)).toBe(
      "12 · Kavya Menon, Asha Rao and 10 more",
    );
    expect(KIN_CLIENT_PAGE.contactsSummary(["Kavya Menon", "Asha Rao"], 2)).toBe(
      "2 · Kavya Menon and Asha Rao",
    );
    expect(KIN_CLIENT_PAGE.contactsSummary(["Kavya Menon"], 1)).toBe("Kavya Menon");
    expect(KIN_CLIENT_PAGE.lastContactSummary("Last contact 21 Nov, 9 days ago: Call")).toBe(
      "21 Nov, 9 days ago: Call",
    );
    // Past its last few, the row counts the whole log.
    expect(KIN_CLIENT_PAGE.lastContactSummary("Last contact 21 Nov, 9 days ago: Call", 50)).toBe(
      "21 Nov, 9 days ago: Call · 50 logged",
    );
    const project = (n: number) => ({
      key: `P-${n}`,
      name: `Project ${n}`,
      party: null,
      owner: { _tag: "person", personId: zoya },
      state: "open",
      targetAt: null,
      targetAllDay: false,
      health: null,
      open: 0,
      late: 0,
      sensitive: false,
      sensitiveInherited: false,
    });
    const nine = {
      ...page({}),
      projects: Array.from({ length: 9 }, (_, n) => project(n + 1)),
    } as unknown as KinPartyPage;
    const phone = kinClientPageView(nine, names, now, true, null, null, 3);
    expect(phone.projects).toHaveLength(3);
    expect(phone.projectsMore).toBe("All 9 projects");
  });

  it("says who adds its contacts to a reader who can't", () => {
    const reader = (can: KinPartyPage["can"], party: Partial<KinPartyPage["party"]> = {}) =>
      kinClientPageView(page(party, can), names, now, false).contactsWho;
    expect(reader({ edit: true, log: true, owner: false })).toBeNull();
    expect(reader({ edit: false, log: true, owner: false, contacts: true })).toBeNull();
    expect(reader({ edit: false, log: true, owner: false, contacts: false })).toBe(
      "Zoya, who looks after this one, and anyone with an open deal here add and change its contacts.",
    );
    expect(reader({ edit: false, log: true, owner: false }, { kind: "vendor" })).toBe(
      "Zoya looks after this one, and adds and changes its contacts.",
    );
  });

  it("takes what the host says this reader may do, and from an older host only the owner level", () => {
    const can = { edit: true, log: true, owner: false };
    expect(kinClientPageView(page({}, can), names, now, false).can).toEqual(can);
    expect(kinClientPageView(page({}), names, now, true).can).toEqual({
      edit: true,
      log: true,
      owner: true,
    });
    expect(kinClientPageView(page({}), names, now, false).can).toEqual({
      edit: false,
      log: false,
      owner: false,
    });
    // Outside India: tax number shows as "Tax number <number>", plus the client-accounts line when on.
    const uk = kinClientPageView(
      page({ gstin: "GB123456789", accountsForTax: true }),
      names,
      now,
      true,
      null,
      "GB",
    );
    expect([uk.tax, uk.accountsForTax]).toEqual([
      "Tax number GB123456789",
      "Accounts for the tax themselves: invoices carry no tax.",
    ]);
    expect(
      kinClientPageView(
        page({ gstin: "27ABCDE1234F1Z5", accountsForTax: true }),
        names,
        now,
        true,
        null,
        "IN",
      ),
    ).toMatchObject({
      tax: "GSTIN 27ABCDE1234F1Z5",
      accountsForTax: "Accounts for the tax themselves: invoices carry no tax.",
    });
  });

  it("shows usable credit rows as amount from day and watches their receipt keys", () => {
    const withCredit = {
      ...page({}),
      credit: [
        {
          key: KinRecordKey.make("RCT-3"),
          amount: { minor: 120_000, currency: "USD" },
          receivedOn: "2026-11-04",
        },
      ],
    } as unknown as KinPartyPage;
    expect(kinClientPageView(withCredit, names, now, true).credit).toEqual([
      { key: "RCT-3", line: "$1,200.00 from 4 Nov" },
    ]);
    expect(kinClientPageKeys(withCredit).has("RCT-3")).toBe(true);
    expect(kinClientPageView(page({}), names, now, false).credit).toEqual([]);
  });
});

describe("kinWorkTimeline", () => {
  const now = new Date("2026-11-20T10:00:00.000Z");
  const rhea = KinPersonId.make("rhea");
  const zoya = KinPersonId.make("zoya");
  const own = KinRecordKey.make("C-4");
  const kindChange = (from: string | null, to: string) =>
    ({
      seq: 1,
      at: "2026-11-20T09:00:00.000Z",
      by: { _tag: "person", personId: rhea },
      via: "ui",
      kind: "updated",
      fields: [{ field: "category", from, to }],
      record: { recordId: KinRecordId.make("r-C-4"), key: own, title: "Fennick", list: "clients" },
    }) as never;
  it.each([
    ["prospect", "client", "marked them a client"],
    ["client", "prospect", "marked them a prospect again"],
    ["vendor", "prospect", "marked them a prospect"],
    ["client", "vendor", "marked them a vendor"],
    ["vendor", "client", "marked them a client"],
  ] as const)("names a move from %s to %s, both ways", (from, to, said) => {
    const line = (me: KinPersonId | null) =>
      kinWorkTimeline(
        [kindChange(from, to)],
        { people: new Map([[rhea, "Rhea"]]), agents: new Map(), me, zone: "UTC" },
        now,
        own,
      )[0]?.text;
    expect(line(rhea)).toBe(`You ${said}`);
    expect(line(zoya)).toBe(`Rhea ${said}`);
  });
});

describe("kinProjectsByClient", () => {
  const now = new Date(2026, 10, 15, 10);
  const meera = KinPersonId.make("meera");
  const names = { people: new Map([[meera, "Meera"]]), agents: new Map(), me: null, zone: null };
  const clients: Record<string, string> = { Pinecrest: "C-1", "Ambermill Foods": "C-2" };
  const project = (key: string, party: string | null, more: Partial<KinProjectRow> = {}) =>
    ({
      recordId: KinRecordId.make(`r-${key}`),
      key: KinRecordKey.make(key),
      name: `Project ${key}`,
      party:
        party === null
          ? null
          : {
              recordId: KinRecordId.make(`r-${party}`),
              key: KinRecordKey.make(clients[party] ?? ""),
              title: party,
            },
      owner: { _tag: "person", personId: meera },
      state: "open",
      targetAt: null,
      targetAllDay: true,
      open: 6,
      late: 0,
      health: "on_track",
      sensitive: false,
      sensitiveInherited: false,
      rev: 1,
      ...more,
    }) satisfies KinProjectRow;

  it("groups under each client by name, with projects not for a client last", () => {
    const groups = kinProjectsByClient(
      [
        project("P-1", null),
        project("P-2", "Pinecrest"),
        project("P-3", "Ambermill Foods"),
        project("P-4", "Pinecrest"),
      ],
      names,
      now,
    );
    expect(groups.map((group) => [group.title, group.rows.map((row) => row.key)])).toEqual([
      ["Ambermill Foods", ["P-3"]],
      ["Pinecrest", ["P-2", "P-4"]],
      ["Not for a client", ["P-1"]],
    ]);
    expect(groups.map((group) => group.party)).toEqual(["C-2", "C-1", null]);
  });

  it("names the lead and counts, with the target only when there is one", () => {
    const target = new Date(2026, 10, 17, 23, 59).toISOString();
    const [withTarget, without] = kinProjectsByClient(
      [project("P-1", "Pinecrest", { targetAt: target }), project("P-2", null)],
      names,
      now,
    ).flatMap((group) => group.rows);
    expect(withTarget?.line).toMatch(/^Meera · 6 open · target \D*17\D*$/);
    expect(without).toMatchObject({ line: "Meera · 6 open", health: { label: "On track" } });
  });

  // The host sends each viewer only the projects they may see; the tab draws no empty heading.
  it.each([
    ["the owner", null, ["P-1", "P-2", "P-3"], "Meera", ["Pinecrest", "Not for a client"]],
    ["its lead", meera, ["P-1", "P-2", "P-3"], "You", ["Pinecrest", "Not for a client"]],
    ["a member on one project", KinPersonId.make("zoya"), ["P-2"], "Meera", ["Pinecrest"]],
  ])("for %s, a heading only over projects there are", (_who, me, shown, lead, headings) => {
    const all = [project("P-1", null), project("P-2", "Pinecrest"), project("P-3", null)];
    const groups = kinProjectsByClient(
      all.filter((row) => shown.includes(row.key)),
      { ...names, me },
      now,
    );
    expect(groups.map((group) => group.title)).toEqual(headings);
    expect(groups.every((group) => group.rows.length > 0)).toBe(true);
    expect(groups[0]?.rows[0]?.line).toBe(`${lead} · 6 open`);
  });

  it("is no groups for no projects", () => {
    expect(kinProjectsByClient([], names, now)).toEqual([]);
  });
});

describe("kinClientsTabs", () => {
  it("offers Deals only to someone with Clients on, and shows Clients for a deals address without it", () => {
    expect(kinClientsTabs(true).map((tab) => tab.id)).toEqual(["clients", "deals", "projects"]);
    // A project lead with Clients off reaches the place for their client, never its deals.
    expect(kinClientsTabs(false).map((tab) => tab.id)).toEqual(["clients", "projects"]);
    expect(kinClientsTabShown("deals", false)).toBe("clients");
    expect(kinClientsTabShown("projects", false)).toBe("projects");
    expect(kinClientsTabShown("deals", true)).toBe("deals");
  });
});

describe("kinProjectPeopleChoices", () => {
  const person = (id: string, displayName: string) => ({
    personId: KinPersonId.make(id),
    orgId: KinOrgId.make("invented-org"),
    handle: id,
    displayName,
    githubLogin: null,
  });
  it("offers teammates then agents at work, never one already on it or retired", () => {
    // Arjun holds a task in it after being taken off: listed, not on it, so offered again.
    const finance = KinAgentId.make("finance");
    const chief = KinAgentId.make("chief");
    const old = KinAgentId.make("old");
    const choices = kinProjectPeopleChoices({
      people: [person("zoya", "Zoya"), person("arjun", "Arjun"), person("dev", "Dev")],
      names: {
        agents: new Map([
          [finance, "Finance"],
          [chief, "Chief of staff"],
          [old, "Old helper"],
        ]),
        retired: new Set([old]),
      },
      on: [
        { who: { _tag: "person", personId: KinPersonId.make("zoya") }, onIt: true },
        { who: { _tag: "agent", agentId: finance }, onIt: true },
        { who: { _tag: "person", personId: KinPersonId.make("arjun") }, onIt: false },
      ],
    });
    expect(choices.map((one) => one.name)).toEqual(["Arjun", "Dev", "Chief of staff"]);
  });
});

describe("kinShortFormFold", () => {
  it("asks the few first and folds the rest, in order, showing what the form opened holding", () => {
    expect(kinShortFormFold("task")).toEqual({
      first: ["title", "owner", "due"],
      more: ["repeat", "with", "client", "project", "notes"],
      moreLine: "Repeats, with, client, project and notes",
    });
    // Opened from a client's page: the client it holds stays in sight; with no projects, none.
    expect(kinShortFormFold("task", { held: ["client"], absent: ["project"] })).toEqual({
      first: ["title", "owner", "due", "client"],
      more: ["repeat", "with", "notes"],
      moreLine: "Repeats, with and notes",
    });
    // A teammate's prospect: no kind to pick and no owner's fields.
    expect(
      kinShortFormFold("party", {
        absent: ["kind", "terms", "address", "tax", "private"],
      }),
    ).toEqual({
      first: ["name", "contact", "value"],
      more: ["source", "tags", "role", "notes"],
      moreLine: "Where they came from, tags, their role and notes",
    });
    // A vendor has no deal, so no amount.
    expect(kinShortFormFold("party", { absent: ["value"] }).first).toEqual(["name", "contact"]);
    expect(kinShortFormFold("deal")).toMatchObject({
      first: ["client", "what", "value", "next"],
      more: ["expected", "stage", "keeper", "source"],
    });
    expect(kinShortFormFold("touch", { held: ["when", "next"] })).toEqual({
      first: ["kind", "note", "when", "next"],
      more: [],
      moreLine: null,
    });
  });

  it("starts the next task with nothing typed and the same who, when and where", () => {
    const party = { key: KinRecordKey.make("C-1"), title: "Invented Tidewater" };
    const draft = {
      title: "Invented: call back",
      owner: { _tag: "person" as const, personId: KinPersonId.make("dev") },
      due: "2026-11-27",
      notes: "Invented note",
      party,
      project: null,
      side: "ours" as const,
      repeat: null,
    };
    expect(kinWorkDraftAnother(draft)).toEqual({ ...draft, title: "", notes: "" });
  });
});

describe("kinNewTaskChoices", () => {
  it("offers a teammate only the projects they lead and no client, as the host takes them", () => {
    const p1 = { key: KinRecordKey.make("P-1") };
    const p2 = { key: KinRecordKey.make("P-2") };
    const choices = { clients: ["C-1"], projects: [p1, p2] };
    const leads = [{ key: p1.key }] as never;
    expect(kinNewTaskChoices(choices, { access: "member", leads })).toEqual({
      clients: [],
      projects: [p1],
    });
    for (const access of ["owner", "co_owner"] as const)
      expect(kinNewTaskChoices(choices, { access, leads: [] })).toBe(choices);
    // Until the host says, or from a host that sends no leads, the host is left to refuse.
    expect(kinNewTaskChoices(choices, null)).toBe(choices);
    expect(kinNewTaskChoices(choices, { access: "member" })).toBe(choices);
    // With Clients on, any client they see goes on their own task.
    expect(
      kinNewTaskChoices(choices, { access: "member", leads, places: { clients: true } as never }),
    ).toEqual({ clients: ["C-1"], projects: [p1] });
    // A task's page moves it only into a project its picker may offer, found by search too.
    expect(kinTaskProjectsAllowed({ access: "member", leads })).toEqual(new Set(["P-1"]));
    expect(kinTaskProjectsAllowed({ access: "co_owner", leads })).toBeNull();
    expect(kinTaskProjectsAllowed(null)).toBeNull();
  });
});

describe("kinProjectPageView", () => {
  const now = new Date("2026-11-18T09:00:00.000Z");
  const rhea = KinPersonId.make("ambermill-rhea");
  const names = { people: new Map([[rhea, "Rhea"]]), agents: new Map(), me: rhea, zone: "UTC" };
  const waiting = {
    recordId: KinRecordId.make("rec-W-8"),
    orgId: KinOrgId.make("ambermill"),
    key: "W-8",
    title: "Invented appointment screen",
    state: "waiting",
    waitingOn: { _tag: "person", personId: rhea },
    owner: { _tag: "person", personId: rhea },
    category: null,
    side: "ours",
    dueAt: null,
    dueAllDay: false,
    late: false,
    confirmed: true,
    sensitive: false,
    working: false,
    pullRequest: null,
    rev: 1,
    createdAt: "2026-11-10T09:00:00.000Z",
    updatedAt: "2026-11-17T09:00:00.000Z",
    closedAt: null,
  } as const;
  const page = (blocked: KinProjectPage["blocked"]): KinProjectPage => ({
    project: {
      recordId: KinRecordId.make("rec-P-1"),
      key: KinRecordKey.make("P-1"),
      name: "Invented booking app",
      party: null,
      owner: { _tag: "person", personId: rhea },
      state: "open",
      targetAt: null,
      targetAllDay: true,
      open: 3,
      late: 0,
      health: "on_track",
      sensitive: false,
      sensitiveInherited: false,
      rev: 1,
      notes: "",
      repos: [],
      healthBecause: { targetPassed: false, late: 0, waitingOverAWeek: 0 },
      createdAt: "2026-11-01T09:00:00.000Z",
      updatedAt: "2026-11-17T09:00:00.000Z",
      closedAt: null,
      seq: 4,
    },
    counts: { open: 3, doing: 0, waiting: blocked.length, done: 0, dropped: 0, late: 0 },
    blocked,
    nextDue: null,
    pullRequests: [],
    changedThisWeek: { items: [], total: 0 },
    seq: 4,
    asOf: "2026-11-18T09:00:00.000Z",
  });

  it("never says nothing is stuck above its own Blocked section", () => {
    expect(kinProjectPageView(page([]), names, now).why).toEqual(["Nothing is late or stuck."]);
    expect(
      kinProjectPageView(
        page([{ record: waiting, on: null, since: "2026-11-17T09:00:00.000Z" }]),
        names,
        now,
      ).why,
    ).toEqual(["Nothing is late."]);
  });

  it("shows the five longest waiting, and past them how many there are in all", () => {
    const rows = Array.from({ length: 50 }, (_, n) => ({
      record: { ...waiting, key: `W-${n + 1}` },
      on: null,
      since: "2026-11-17T09:00:00.000Z",
    }));
    const capped = { ...page(rows), counts: { ...page(rows).counts, waiting: 52 } };
    const view = kinProjectPageView(capped, names, now);
    expect(view.blocked.map((row) => row.key)).toEqual(["W-1", "W-2", "W-3", "W-4", "W-5"]);
    expect(view.blockedMore).toBe("All 52 waiting");
    expect(kinProjectPageView(page(rows.slice(0, 5)), names, now).blockedMore).toBeNull();
  });

  it("leaves the money and overdue invoices off the page with Invoices and quotes off", () => {
    const base = page([]);
    const billed: KinProjectPage = {
      ...base,
      project: {
        ...base.project,
        health: "at_risk",
        healthBecause: { ...base.project.healthBecause, overdueInvoices: 1 },
      },
      money: {
        quoted: [],
        invoiced: [{ minor: 500000, currency: "INR" }],
        received: [],
        unpaid: [],
      },
    };
    const shown = kinProjectPageView(billed, names, now);
    expect(shown.money.map((line) => line.label)).toEqual(["Invoiced"]);
    expect(shown.why).toContain("1 invoice for this project is overdue.");
    const invoicesOff = {
      rev: 2,
      sections: [
        { id: "money", on: true },
        { id: "invoices", on: false },
      ],
    };
    const hidden = kinProjectPageView(billed, names, now, invoicesOff);
    expect(hidden.money).toEqual([]);
    expect(hidden.why).not.toContain("1 invoice for this project is overdue.");
  });

  it("opens on done of the counted tasks, the next milestone and money as one row", () => {
    const base = page([]);
    const milestone = (key: string, state: "open" | "done", done: number) => ({
      recordId: KinRecordId.make(`rec-${key}`),
      key: KinRecordKey.make(key),
      title: `Invented ${key}`,
      state,
      dueAt: null,
      dueAllDay: true,
      total: 10,
      done,
      late: false,
      atRisk: false,
      rev: 1,
    });
    const full: KinProjectPage = {
      ...base,
      counts: { open: 20, doing: 8, waiting: 5, done: 25, dropped: 2, late: 0 },
      milestones: [milestone("M-1", "done", 10), milestone("M-2", "open", 4)],
      money: {
        quoted: [{ minor: 106200000, currency: "INR" }],
        invoiced: [{ minor: 31860000, currency: "INR" }],
        received: [{ minor: 31860000, currency: "INR" }],
        unpaid: [{ minor: 0, currency: "INR" }],
      },
    };
    const view = kinProjectPageView(full, names, now);
    // Dropped tasks are neither done nor still to do, so the count leaves them out.
    expect(view.progress?.line).toBe("25 of 58 done");
    expect(view.openTasks).toBe(33);
    expect(view.closedTasks).toEqual({
      label: "27 done and dropped",
      detail: "25 done · 2 dropped",
    });
    expect(view.nextMilestone?.key).toBe("M-2");
    expect(view.milestones.map((one) => one.next)).toEqual([false, true]);
    expect(view.money.map((line) => line.label)).toEqual(["Value", "Invoiced", "Received"]);
    expect(view.moneyLine).toEqual({ text: "₹10,62,000 value · nothing owed now", owed: false });
    const owing = kinProjectPageView(
      {
        ...full,
        money: { ...full.money!, unpaid: [{ minor: 962500, currency: "EUR" }] },
      },
      names,
      now,
    );
    expect(owing.moneyLine).toEqual({ text: "Client owes €9,625", owed: true });
    expect(owing.money.at(-1)).toEqual({ label: "Client owes", value: "€9,625" });
    expect(kinProjectPageView(base, names, now).closedTasks).toBeNull();
    expect(
      kinProjectPageView({ ...base, counts: { ...base.counts, open: 0 } }, names, now).progress,
    ).toBeNull();
  });

  it("shows a few open tasks and people, then one row that says how many more", () => {
    const records = ["W-1", "W-2", "W-3", "W-4"];
    expect(kinProjectTasks({ records, total: 33 }, 30)).toEqual({
      records,
      open: 33,
      all: "All 33 open tasks",
    });
    expect(kinProjectTasks({ records, total: 4 }, 4).all).toBeNull();
    // Before the read lands, the page's own count titles the section and no row promises more.
    expect(kinProjectTasks(null, 33)).toEqual({ records: [], open: 33, all: null });
    const people = Array.from({ length: 25 }, (_, n) => n);
    expect(kinProjectPeopleFold(people, 8, false)).toEqual({
      rows: people.slice(0, 8),
      toggle: "Show 17 more people",
    });
    expect(kinProjectPeopleFold(people, 8, true)).toEqual({ rows: people, toggle: "Show fewer" });
    expect(kinProjectPeopleFold(people.slice(0, 8), 8, false).toggle).toBeNull();
  });

  it("offers nothing new under a project opened by its link while Clients is off", () => {
    const clientsOff = { rev: 3, sections: [{ id: "clients", on: false }] };
    expect(kinProjectPageView(page([]), names, now).adds).toBe(true);
    expect(kinProjectPageView(page([]), names, now, clientsOff).adds).toBe(false);
  });
});

describe("the projects list's end", () => {
  it("counts a client's projects and marks the end only once the whole list has come", () => {
    const group = (rows: number) => ({
      id: "client:C-1",
      title: "Invented Clinics",
      party: null,
      rows: Array.from({ length: rows }) as never,
    });
    expect(kinProjectsGroupCount(group(3), false)).toBe(3);
    expect(kinProjectsGroupCount(group(1), false)).toBeNull();
    expect(kinProjectsGroupCount(group(3), true)).toBeNull();
    expect(kinProjectsEnd({ view: "open", text: "" }, 14, false)).toBe(
      "14 open projects. That's everything.",
    );
    expect(kinProjectsEnd({ view: "done", text: "" }, 1, false)).toBe(
      "1 done project. That's everything.",
    );
    expect(kinProjectsEnd({ view: "open", text: "" }, 50, true)).toBeNull();
    expect(kinProjectsEnd({ view: "open", text: "" }, 0, false)).toBeNull();
  });

  it("writes a form's day in words, the same wherever the reader is", () => {
    expect(kinFormDayText("2026-12-01")).toBe("Dec 1, 2026");
  });
});

describe("kinClientPrivateNote", () => {
  it.each([
    [
      "names who stops seeing it",
      true,
      false,
      ["Arjun", "Zoya"],
      "Arjun and Zoya will no longer see this client.",
    ],
    [
      "names three",
      true,
      false,
      ["Arjun", "Dev Malhotra", "Zoya"],
      "Arjun, Dev Malhotra and Zoya will no longer see this client.",
    ],
    [
      "says when nobody loses it",
      true,
      false,
      [],
      "Nobody else sees this client now, so nobody loses it.",
    ],
    [
      "keeps the plain line without the host's list",
      true,
      false,
      undefined,
      "Private. Only the owner and co-owners see this client, its projects and what's owed.",
    ],
    [
      "keeps the plain line once private",
      true,
      true,
      ["Arjun"],
      "Private. Only the owner and co-owners see this client, its projects and what's owed.",
    ],
    [
      "says the team sees it when it isn't",
      false,
      true,
      undefined,
      "Your team will be able to see this client. Terms and contact details stay private.",
    ],
  ] as const)("%s", (_name, on, was, hides, text) => {
    expect(kinClientPrivateNote({ private: on, wasPrivate: was, hides })).toBe(text);
  });
});
