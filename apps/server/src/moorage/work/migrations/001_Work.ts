import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const keys = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

// Moorage's Work taxonomy: the kinds, the kinds each may sit under, and each kind's states with how
// they are entered and where they move. The server checks every move against these rows.
const DECIDED = [
  "proposed",
  "Proposed",
  1,
  0,
  "transition",
  "none",
  ["accepted", "rejected"],
] as const;
const PLANNING_STATES = [
  DECIDED,
  ["accepted", "Ready", 0, 0, "transition", "owner", ["done", "rejected"]],
  ["done", "Done", 0, 1, "person", "none", []],
  ["rejected", "Rejected", 0, 1, "reject", "owner", []],
] as const;
const BUILT_STATES = [
  DECIDED,
  [
    "accepted",
    "Ready",
    0,
    0,
    "transition",
    "owner_or_correction",
    ["in_progress", "landed", "rejected"],
  ],
  ["in_progress", "In progress", 0, 0, "run", "none", ["accepted", "landed", "rejected"]],
  ["landed", "Merged", 0, 0, "landing", "none", ["on_dev", "released", "done"]],
  ["on_dev", "On dev", 0, 0, "dev", "none", ["released", "done"]],
  ["released", "Released", 0, 0, "release", "none", ["done"]],
  ["done", "Done", 0, 1, "person", "none", []],
  ["rejected", "Rejected", 0, 1, "reject", "owner", []],
] as const;
const TASK_STATES = [
  ["to_do", "To do", 1, 0, "transition", "none", ["landed", "dropped"]],
  ["landed", "Merged", 0, 0, "landing", "none", []],
  ["dropped", "Dropped", 0, 1, "drop", "none", []],
] as const;
const KINDS = [
  ["epic", "Epic", "Epics", [], 1, PLANNING_STATES],
  ["feature", "Feature", "Features", ["epic"], 1, PLANNING_STATES],
  ["story", "Story", "Stories", ["feature"], 1, BUILT_STATES],
  ["bug", "Bug", "Bugs", ["feature"], 1, BUILT_STATES],
  ["task", "Task", "Tasks", ["story", "bug"], 0, TASK_STATES],
] as const;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE work_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      list_revision INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`INSERT INTO work_state (id) VALUES (1)`;

  yield* sql`
    CREATE TABLE work_kinds (
      key TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      plural_label TEXT NOT NULL,
      parents_json TEXT NOT NULL,
      top_level INTEGER NOT NULL,
      position INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE work_kind_states (
      kind TEXT NOT NULL REFERENCES work_kinds (key) ON DELETE CASCADE,
      key TEXT NOT NULL,
      label TEXT NOT NULL,
      starting INTEGER NOT NULL,
      final INTEGER NOT NULL,
      entry TEXT NOT NULL,
      decision TEXT NOT NULL,
      moves_json TEXT NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (kind, key)
    )
  `;
  for (const [position, [key, label, plural, parents, topLevel, states]] of KINDS.entries()) {
    yield* sql`
      INSERT INTO work_kinds ${sql.insert({
        key,
        label,
        plural_label: plural,
        parents_json: keys(parents),
        top_level: topLevel,
        position,
      })}
    `;
    for (const [
      index,
      [state, stateLabel, starting, final, entry, decision, moves],
    ] of states.entries())
      yield* sql`
        INSERT INTO work_kind_states ${sql.insert({
          kind: key,
          key: state,
          label: stateLabel,
          starting,
          final,
          entry,
          decision,
          moves_json: keys(moves),
          position: index,
        })}
      `;
  }

  // A Product's tags, and what its Areas mean; the Areas themselves are the Product's.
  yield* sql`
    CREATE TABLE work_words (
      product TEXT NOT NULL,
      list TEXT NOT NULL CHECK (list IN ('area', 'tag')),
      name TEXT NOT NULL,
      meaning TEXT NOT NULL,
      PRIMARY KEY (product, list, name)
    )
  `;

  // One sequence for items, Milestones and Goals, as an Organization's in Moorage.
  yield* sql`
    CREATE TABLE work_numbers (
      number INTEGER PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('item', 'milestone', 'goal'))
    )
  `;

  // Texts and short lists are columns; what grows with time has a table of its own.
  yield* sql`
    CREATE TABLE work_items (
      id TEXT PRIMARY KEY,
      number INTEGER NOT NULL UNIQUE REFERENCES work_numbers (number),
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      state TEXT NOT NULL,
      product TEXT NOT NULL,
      project TEXT NOT NULL,
      parent INTEGER,
      rank REAL,
      area TEXT,
      tags_json TEXT NOT NULL,
      priority TEXT NOT NULL,
      size TEXT,
      risk TEXT NOT NULL,
      impact TEXT NOT NULL,
      origin TEXT NOT NULL,
      owner_json TEXT,
      collaborators_json TEXT NOT NULL,
      problem_statement TEXT NOT NULL,
      expected_outcome TEXT NOT NULL,
      scope_included TEXT NOT NULL,
      scope_excluded TEXT NOT NULL,
      approach TEXT NOT NULL,
      requirements_json TEXT NOT NULL,
      acceptance_json TEXT NOT NULL,
      next_requirement_id INTEGER NOT NULL,
      next_acceptance_id INTEGER NOT NULL,
      covers_json TEXT NOT NULL,
      touches_json TEXT NOT NULL,
      revision INTEGER NOT NULL,
      touched INTEGER NOT NULL,
      archived INTEGER NOT NULL,
      created_by_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      goal INTEGER,
      hold_json TEXT,
      trigger_json TEXT,
      review_flags_json TEXT NOT NULL,
      done_json TEXT
    )
  `;
  yield* sql`CREATE INDEX work_items_parent ON work_items (parent)`;

  yield* sql`
    CREATE TABLE work_aliases (
      alias TEXT PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES work_items (id) ON DELETE CASCADE
    )
  `;
  yield* sql`CREATE INDEX work_aliases_item ON work_aliases (item_id)`;

  yield* sql`
    CREATE TABLE work_decisions (
      item_id TEXT NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      status TEXT NOT NULL,
      way TEXT NOT NULL,
      words TEXT,
      corrects_number INTEGER,
      corrects_line INTEGER,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (item_id, sequence)
    )
  `;
  yield* sql`
    CREATE TABLE work_landings (
      item_id TEXT NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      line INTEGER NOT NULL,
      commit_sha TEXT NOT NULL,
      revision INTEGER NOT NULL,
      task INTEGER,
      standing TEXT NOT NULL,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (item_id, sequence)
    )
  `;
  yield* sql`CREATE INDEX work_landings_commit ON work_landings (commit_sha)`;
  yield* sql`
    CREATE TABLE work_notes (
      item_id TEXT NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      text TEXT NOT NULL,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (item_id, sequence)
    )
  `;
  yield* sql`
    CREATE TABLE work_timeline (
      item_id TEXT NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      from_state TEXT,
      to_state TEXT NOT NULL,
      revision INTEGER NOT NULL,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      why TEXT,
      decision INTEGER,
      fact_json TEXT,
      PRIMARY KEY (item_id, sequence)
    )
  `;
  yield* sql`
    CREATE TABLE work_gate_history (
      item_id TEXT NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      gate TEXT NOT NULL,
      action TEXT NOT NULL,
      text TEXT,
      question INTEGER,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (item_id, sequence)
    )
  `;
  // A link is kept as this item sees it; the other item keeps the reverse.
  yield* sql`
    CREATE TABLE work_links (
      item_id TEXT NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      type TEXT NOT NULL,
      other INTEGER NOT NULL,
      reason TEXT,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (item_id, sequence)
    )
  `;
  yield* sql`
    CREATE TABLE work_development (
      item_id TEXT NOT NULL REFERENCES work_items (id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      kind TEXT NOT NULL,
      url TEXT NOT NULL,
      state TEXT,
      title TEXT,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (item_id, sequence)
    )
  `;
  // Commits a merged pull request carried. Until the server watches GitHub, somebody records it.
  yield* sql`
    CREATE TABLE work_merged_commits (
      commit_sha TEXT PRIMARY KEY,
      pull_request TEXT NOT NULL,
      by_json TEXT NOT NULL,
      at INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE work_milestones (
      id TEXT PRIMARY KEY,
      number INTEGER NOT NULL UNIQUE REFERENCES work_numbers (number),
      project TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      outcome TEXT NOT NULL,
      status TEXT NOT NULL,
      target_start TEXT,
      target_end TEXT,
      series_json TEXT,
      version INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE work_milestone_members (
      item_number INTEGER PRIMARY KEY,
      milestone_id TEXT NOT NULL REFERENCES work_milestones (id) ON DELETE CASCADE,
      position INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE work_goals (
      id TEXT PRIMARY KEY,
      number INTEGER NOT NULL UNIQUE REFERENCES work_numbers (number),
      product TEXT NOT NULL,
      name TEXT NOT NULL,
      why TEXT NOT NULL,
      retired INTEGER NOT NULL,
      measure_json TEXT NOT NULL,
      events_json TEXT NOT NULL,
      version INTEGER NOT NULL
    )
  `;
});
