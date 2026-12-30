import * as NodeUtil from "node:util";

import type {
  CabriCodeAdminOrgTheme,
  CabriCodeOrgThemeCreateInput,
  CabriCodeOrgThemesState,
  CabriCodeOrgThemeUpdateInput,
  CabriCodeWorkspaceDefaultsUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeOrgWorkspaceDefaults,
  CabriCodeValidationError,
  CabriCodeWorkspaceDefaults,
} from "@t3tools/contracts/cabricodeCloud";
import {
  isOrgBuiltInThemeId,
  ORG_BUILT_IN_THEME_IDS,
  orgThemeDefinitionOf,
  parseOrgTheme,
} from "@t3tools/shared/cabricodeOrgTheme";
import { sidebarRowLayoutProblem } from "@t3tools/shared/sidebarRowLayout";
import { getThemeModes } from "@t3tools/shared/themeFile";
import { BUILT_IN_THEMES, type ThemeDefinition } from "@t3tools/shared/themePalettes";
import { and, asc, eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { recordAudit } from "../auth/audit.ts";
import { lockOrgSettings } from "../auth/orgSettings.ts";
import * as CloudDb from "../db.ts";
import * as IssueAccess from "../issues/IssueAccess.ts";
import { orgSettings, orgThemes } from "../persistence/schema.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isForbidden,
  lockActiveOrg,
  lockManager,
  makeRequireOrg,
  makeTransaction,
  notFound,
} from "./guards.ts";

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError | CabriCodeValidationError;

interface ThemeTarget {
  readonly orgId: CabriCodeOrgId;
  readonly themeId: string;
}

/**
 * The themes an org makes, and what its members start with. Whoever manages the org changes them,
 * and every member reads them. Nothing changes while the org is suspended.
 */
export class OrgThemeService extends Context.Service<
  OrgThemeService,
  {
    readonly get: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgThemesState, ReadError>;
    readonly create: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeOrgThemeCreateInput,
    ) => Effect.Effect<CabriCodeAdminOrgTheme, WriteError>;
    readonly update: (
      caller: AdminCaller,
      target: ThemeTarget,
      input: CabriCodeOrgThemeUpdateInput,
    ) => Effect.Effect<CabriCodeAdminOrgTheme, WriteError>;
    /** Refused for the org's default theme, which nobody should lose by accident. */
    readonly delete: (caller: AdminCaller, target: ThemeTarget) => Effect.Effect<void, WriteError>;
    readonly updateDefaults: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeWorkspaceDefaultsUpdateInput,
    ) => Effect.Effect<CabriCodeWorkspaceDefaults, WriteError>;
    /** For the org's members and its machines. */
    readonly read: (
      principal: Parameters<IssueAccess.IssueAccess["Service"]["requireOrg"]>[0],
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgWorkspaceDefaults, IssueAccess.AccessError>;
  }
>()("@cabricode/cloud/admin/OrgThemeService") {}

/** Every client of the org loads all of them, and browsers keep about 5 MB. */
const MAX_ORG_THEMES = 20;

type ThemeRow = typeof orgThemes.$inferSelect;
const toTheme = (row: ThemeRow): CabriCodeAdminOrgTheme => ({
  themeId: row.themeId,
  label: row.label,
  definition: orgThemeDefinitionOf(JSON.parse(row.definitionJson) as ThemeDefinition),
  createdByUserId: row.createdByUserId,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** What `parseOrgTheme` makes of it, or why it is refused. */
const checkTheme = (input: Parameters<typeof parseOrgTheme>[0]) => {
  try {
    return parseOrgTheme(input);
  } catch (error) {
    return invalid(error instanceof Error ? error.message : "The theme is not valid.");
  }
};
const isTheme = (value: ReturnType<typeof checkTheme>): value is ThemeDefinition =>
  "appearance" in value;

const loadThemes = async (tx: CloudDb.CloudDatabase, orgId: string) =>
  (
    await tx
      .select()
      .from(orgThemes)
      .where(eq(orgThemes.orgId, orgId))
      .orderBy(asc(orgThemes.label), asc(orgThemes.themeId))
  ).map(toTheme);

/** Take `lockOrgSettings` first to change it. */
const findTheme = async (tx: CloudDb.CloudDatabase, { orgId, themeId }: ThemeTarget) => {
  const [row] = await tx
    .select()
    .from(orgThemes)
    .where(and(eq(orgThemes.orgId, orgId), eq(orgThemes.themeId, themeId)));
  return row;
};

const loadDefaults = async (
  tx: CloudDb.CloudDatabase,
  orgId: string,
): Promise<CabriCodeWorkspaceDefaults> => {
  const [row] = await tx.select().from(orgSettings).where(eq(orgSettings.orgId, orgId));
  const layout = row?.defaultSidebarRowLayoutJson;
  return {
    defaultThemeId: row?.defaultThemeId ?? null,
    defaultThemeSetAt: row?.defaultThemeSetAt?.toISOString() ?? null,
    themeLocked: row?.themeLocked ?? false,
    defaultAppearance: row?.defaultAppearance ?? null,
    defaultAppearanceSetAt: row?.defaultAppearanceSetAt?.toISOString() ?? null,
    defaultSidebarRowLayout: layout == null ? null : JSON.parse(layout),
    defaultSidebarRowLayoutSetAt: row?.defaultSidebarRowLayoutSetAt?.toISOString() ?? null,
    recommendedModels: JSON.parse(row?.recommendedModelsJson ?? "[]"),
    hiddenModels: JSON.parse(row?.hiddenModelsJson ?? "[]"),
    defaultProvider: row?.defaultProvider ?? null,
    defaultModel: row?.defaultModel ?? null,
  };
};

const unique = (models: ReadonlyArray<string> | undefined) => models && [...new Set(models)];

/** Why these do not go together, or undefined. The default theme is looked up by the caller. */
const defaultsProblem = (next: CabriCodeWorkspaceDefaults): string | undefined => {
  if (next.themeLocked && next.defaultThemeId === null) {
    return "Choose a default theme before you enforce it, or stop enforcing it first.";
  }
  if (next.defaultModel !== null && next.defaultProvider === null) {
    return "Choose the provider of the default model.";
  }
  const layout = next.defaultSidebarRowLayout;
  const layoutProblem = layout && sidebarRowLayoutProblem(layout);
  if (layoutProblem) return layoutProblem;
  const both = next.recommendedModels.find((model) => next.hiddenModels.includes(model));
  if (both !== undefined) return `"${both}" cannot be both recommended and hidden.`;
  const { defaultModel, defaultProvider, hiddenModels } = next;
  return defaultModel !== null &&
    [defaultModel, `${defaultProvider}/${defaultModel}`].some((id) => hiddenModels.includes(id))
    ? "The default model cannot be hidden."
    : undefined;
};

/** Later than the last time whatever the clock does, because clients apply each time once. */
const later = (
  column: "defaultThemeSetAt" | "defaultAppearanceSetAt" | "defaultSidebarRowLayoutSetAt",
) => sql`greatest(clock_timestamp(), ${orgSettings[column]} + interval '1 millisecond')`;

export const layer = Layer.effect(
  OrgThemeService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const access = yield* IssueAccess.IssueAccess;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);

    /** One change at a time to what an org set, by someone who still manages it. */
    const lock = async (tx: CloudDb.CloudDatabase, caller: AdminCaller, orgId: string) => {
      await lockOrgSettings(tx, orgId);
      const refused = await lockActiveOrg(tx, orgId);
      if (refused) return refused;
      const current = await lockManager(tx, caller, orgId);
      return isForbidden(current) ? current : undefined;
    };

    /** Names a theme and never holds its colors or CSS. */
    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted",
      row: ThemeRow,
      metadata: Readonly<Record<string, unknown>> = {},
    ) =>
      recordAudit(tx, {
        action: `org.theme_${action}`,
        orgId: row.orgId,
        actorUserId: caller.principal.userId,
        targetType: "org_theme",
        targetId: row.id,
        metadata: { themeId: row.themeId, label: row.label, ...metadata },
        headers: caller.headers,
      });

    return OrgThemeService.of({
      get: Effect.fn("OrgThemeService.get")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        const { themes, defaults } = yield* db.run("admin-get-org-themes", async (tx) => ({
          themes: await loadThemes(tx, orgId),
          defaults: await loadDefaults(tx, orgId),
        }));
        const builtInThemes = ORG_BUILT_IN_THEME_IDS.map((themeId) => {
          const theme = BUILT_IN_THEMES.find(({ id }) => id === themeId);
          return {
            themeId,
            label: theme?.label ?? "Stock",
            appearances: theme ? getThemeModes(theme) : (["light", "dark"] as const),
          };
        });
        return { themes, builtInThemes, defaults };
      }),

      create: Effect.fn("OrgThemeService.create")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        const theme = checkTheme(input);
        if (!isTheme(theme)) return yield* theme;
        return yield* transaction("admin-create-org-theme", async (tx) => {
          const refused = await lock(tx, caller, orgId);
          if (refused) return refused;
          const existing = await tx
            .select({ themeId: orgThemes.themeId })
            .from(orgThemes)
            .where(eq(orgThemes.orgId, orgId));
          if (existing.some(({ themeId }) => themeId === input.themeId)) {
            return conflict(`Another theme has the id "${input.themeId}". Choose a different one.`);
          }
          if (existing.length >= MAX_ORG_THEMES) {
            return conflict(`An organization can have ${MAX_ORG_THEMES} themes. Delete one first.`);
          }
          const [row] = await tx
            .insert(orgThemes)
            .values({
              orgId,
              themeId: theme.id,
              label: theme.label,
              definitionJson: JSON.stringify(theme),
              createdByUserId: caller.principal.userId,
            })
            .returning();
          await audit(tx, caller, "created", row!);
          return toTheme(row!);
        });
      }),

      update: Effect.fn("OrgThemeService.update")(function* (caller, target, input) {
        yield* requireOrg(caller, target.orgId);
        return yield* transaction("admin-update-org-theme", async (tx) => {
          const refused = await lock(tx, caller, target.orgId);
          if (refused) return refused;
          const row = await findTheme(tx, target);
          if (!row) return notFound("Theme");
          const before = toTheme(row);
          const theme = checkTheme({
            themeId: row.themeId,
            label: input.label ?? before.label,
            definition: input.definition ?? before.definition,
          });
          if (!isTheme(theme)) return theme;
          const definitionJson = JSON.stringify(theme);
          if (definitionJson === row.definitionJson) return before;
          const [saved] = await tx
            .update(orgThemes)
            .set({ label: theme.label, definitionJson, updatedAt: sql`now()` })
            .where(eq(orgThemes.id, row.id))
            .returning();
          const colorsChanged = !NodeUtil.isDeepStrictEqual(
            toTheme(saved!).definition,
            before.definition,
          );
          await audit(tx, caller, "updated", saved!, {
            changed: [
              ...(row.label === theme.label ? [] : ["label"]),
              ...(colorsChanged ? ["definition"] : []),
            ],
            ...(row.label !== theme.label && { previousLabel: row.label }),
          });
          return toTheme(saved!);
        });
      }),

      delete: Effect.fn("OrgThemeService.delete")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        yield* transaction("admin-delete-org-theme", async (tx) => {
          const refused = await lock(tx, caller, target.orgId);
          if (refused) return refused;
          const row = await findTheme(tx, target);
          if (!row) return notFound("Theme");
          const { defaultThemeId } = await loadDefaults(tx, target.orgId);
          if (defaultThemeId === row.themeId) {
            return conflict("This is the organization's default theme. Choose another one first.");
          }
          await tx.delete(orgThemes).where(eq(orgThemes.id, row.id));
          await audit(tx, caller, "deleted", row);
          return undefined;
        });
      }),

      updateDefaults: Effect.fn("OrgThemeService.updateDefaults")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        return yield* transaction("admin-update-workspace-defaults", async (tx) => {
          const refused = await lock(tx, caller, orgId);
          if (refused) return refused;
          const before = await loadDefaults(tx, orgId);
          const { reassertDefaultTheme = false, ...values } = input;
          const given = Object.fromEntries(
            Object.entries({
              ...values,
              recommendedModels: unique(values.recommendedModels),
              hiddenModels: unique(values.hiddenModels),
            }).filter(([, value]) => value !== undefined),
          );
          const next: CabriCodeWorkspaceDefaults = { ...before, ...given };
          const problem = defaultsProblem(next);
          if (problem !== undefined) return invalid(problem);
          const themeId = next.defaultThemeId;
          if (
            themeId !== null &&
            !isOrgBuiltInThemeId(themeId) &&
            !(await findTheme(tx, { orgId, themeId }))
          ) {
            return invalid(`The organization has no theme "${themeId}".`);
          }
          if (reassertDefaultTheme && themeId === null) {
            return invalid("There is no default theme to apply again.");
          }
          const changed = Object.keys(given).filter(
            (name) =>
              !NodeUtil.isDeepStrictEqual(Reflect.get(before, name), Reflect.get(next, name)),
          );
          if (changed.length === 0 && !reassertDefaultTheme) return before;
          const themeSet =
            reassertDefaultTheme ||
            changed.includes("defaultThemeId") ||
            changed.includes("themeLocked");
          const layout = next.defaultSidebarRowLayout;
          const row = {
            defaultThemeId: next.defaultThemeId,
            themeLocked: next.themeLocked,
            defaultAppearance: next.defaultAppearance,
            defaultSidebarRowLayoutJson: layout === null ? null : JSON.stringify(layout),
            recommendedModelsJson: JSON.stringify(next.recommendedModels),
            hiddenModelsJson: JSON.stringify(next.hiddenModels),
            defaultProvider: next.defaultProvider,
            defaultModel: next.defaultModel,
            updatedByUserId: caller.principal.userId,
            updatedAt: sql`now()`,
          };
          const now = sql`clock_timestamp()`;
          const appearanceSet = changed.includes("defaultAppearance");
          const layoutSet = changed.includes("defaultSidebarRowLayout");
          await tx
            .insert(orgSettings)
            .values({
              orgId,
              ...row,
              ...(themeSet && { defaultThemeSetAt: now }),
              ...(appearanceSet && { defaultAppearanceSetAt: now }),
              ...(layoutSet && { defaultSidebarRowLayoutSetAt: now }),
            })
            .onConflictDoUpdate({
              target: orgSettings.orgId,
              set: {
                ...row,
                ...(themeSet && { defaultThemeSetAt: later("defaultThemeSetAt") }),
                ...(appearanceSet && { defaultAppearanceSetAt: later("defaultAppearanceSetAt") }),
                ...(layoutSet && {
                  defaultSidebarRowLayoutSetAt: later("defaultSidebarRowLayoutSetAt"),
                }),
              },
            });
          await recordAudit(tx, {
            action: "org.workspace_defaults_updated",
            orgId,
            actorUserId: caller.principal.userId,
            targetType: "organization",
            targetId: orgId,
            metadata: {
              ...Object.fromEntries(
                changed
                  .filter((name) => name !== "defaultSidebarRowLayout")
                  .map((name) => [
                    name,
                    { from: Reflect.get(before, name), to: Reflect.get(next, name) },
                  ]),
              ),
              ...(layoutSet && {
                defaultSidebarRowLayout: layout === null ? "removed" : "changed",
              }),
              ...(reassertDefaultTheme && { reassertedThemeId: themeId }),
            },
            headers: caller.headers,
          });
          return loadDefaults(tx, orgId);
        });
      }),

      read: Effect.fn("OrgThemeService.read")(function* (principal, orgId) {
        const { org } = yield* access.requireOrg(principal, orgId, "read");
        return yield* db.run("get-workspace-defaults", async (tx) => ({
          orgId,
          organizationName: org.name,
          themes: (await loadThemes(tx, orgId)).map(({ themeId, label, definition }) => ({
            themeId,
            label,
            definition,
          })),
          ...(await loadDefaults(tx, orgId)),
        }));
      }),
    });
  }),
);
