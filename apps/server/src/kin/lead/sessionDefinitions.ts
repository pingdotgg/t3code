import type { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { defaultRecipes } from "../gendocs/recipeDefaults.ts";
import { recipeLabelled } from "../gendocs/recipeLabels.ts";
import { KinWorkspace } from "../gendocs/workspace.ts";
import * as KinShell from "../shell/KinShell.ts";
import { sectionOfRegister } from "../shell/sections.ts";
import { formatMinor } from "../work/money.ts";
import { readOwnerZone } from "../work/recordRows.ts";
import { allLists, type FieldDef } from "../work/registers.ts";
import { findBankList } from "../work/statements/bankList.ts";

const Definition = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  value: Schema.String,
  revision: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  at: Schema.optionalKey(Schema.Number),
  who: Schema.optionalKey(Schema.String),
});
type Definition = typeof Definition.Type;

export const SessionDefinitions = Schema.Struct({
  standingRules: Schema.String,
  lists: Schema.Array(
    Schema.Struct({ ...Definition.fields, archivedAt: Schema.NullOr(Schema.Number) }),
  ),
  budgets: Schema.Array(Definition),
  recipes: Schema.Array(Definition),
  moneyOn: Schema.Boolean,
  zone: Schema.String,
});
export type SessionDefinitions = typeof SessionDefinitions.Type;

const fieldsText = (
  fields: ReadonlyArray<Pick<FieldDef, "key" | "type" | "choices" | "retired">>,
) =>
  `fields: ${
    fields
      .filter((field) => field.retired !== true)
      .map(
        ({ key, type, choices }) =>
          `${key} (${type}${choices?.length ? `: ${choices.join(", ")}` : ""})`,
      )
      .join(", ") || "none"
  }`;

// The runner supplies rules from an owner-only briefing and calls this only for the owner seat.
export const readSessionDefinitions = Effect.fn("KinSessionDefinitions.read")(function* (
  orgId: KinOrgId,
  standingRules: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const workspace = yield* KinWorkspace;
  const shell = yield* KinShell.get(orgId);
  const moneyOn = KinShell.sectionOn(shell, "money");
  const bank = (yield* findBankList(orgId))?.id;
  const lists: ReadonlyArray<Definition & { readonly archivedAt: number | null }> = [
    ...(yield* allLists(orgId)).values(),
  ].flatMap((def) => {
    if (def.builtIn !== null) return [];
    const section = sectionOfRegister({
      id: def.id,
      payments: def.payments === true ? 1 : null,
      bankRegister: def.id === bank ? 1 : 0,
    });
    if (section !== null && !KinShell.sectionOn(shell, section)) return [];
    return [
      {
        key: def.id,
        name: def.name,
        value: fieldsText(def.fields),
        revision: def.rev,
        archivedAt: def.archivedAt,
      },
    ];
  });
  const budgetRows = moneyOn
    ? yield* sql<{
        key: string;
        category: string | null;
        project: string | null;
        currency: string;
        limit: number;
        at: number;
        who: string | null;
      }>`SELECT b.budget_id AS key, b.category, b.project_id AS project, b.currency,
        b.limit_minor AS "limit", b.set_at AS at, COALESCE(p.display_name, a.display_name) AS who
        FROM kin_money_budgets b
        LEFT JOIN kin_people p ON p.org_id = b.org_id AND b.set_by_kind = 'person' AND p.person_id = b.set_by_id
        LEFT JOIN kin_agents a ON a.org_id = b.org_id AND b.set_by_kind = 'agent' AND a.agent_id = b.set_by_id
        WHERE b.org_id = ${orgId} ORDER BY b.budget_id`
    : [];
  const budgets: ReadonlyArray<Definition> = budgetRows.map((row) => ({
    key: row.key,
    name: [row.category, row.project === null ? null : `project ${row.project}`]
      .filter((part) => part !== null)
      .join(", "),
    value: `monthly limit: ${formatMinor(BigInt(row.limit), row.currency)} (${row.currency})`,
    at: row.at,
    ...(row.who === null ? {} : { who: row.who }),
  }));
  const catalog = yield* workspace.recipes(orgId);
  const defaults = yield* defaultRecipes(orgId, catalog);
  const recipes: ReadonlyArray<Definition> = yield* Effect.forEach(catalog, (recipe) =>
    recipeLabelled(orgId, recipe).pipe(
      Effect.map((labelled) => ({
        key: recipe.name,
        name: recipe.name,
        value: [
          recipe.kind,
          `inputs: ${recipe.inputs.map(({ name, type }) => `${name} (${type})`).join(", ") || "none"}`,
          ...(defaults.has(recipe.name) ? ["default recipe"] : []),
          ...(recipe.sensitive || labelled ? ["confidential"] : []),
        ].join("; "),
        revision: recipe.commit,
        ...(recipe.changedAt === null ? {} : { at: recipe.changedAt }),
        ...(recipe.changed._tag === "starter" ? { who: "Kin" } : {}),
      })),
    ),
  );
  return {
    standingRules: standingRules.trim() === "" ? "" : standingRules,
    lists,
    budgets,
    recipes,
    moneyOn,
    zone: yield* readOwnerZone(orgId),
  };
});
