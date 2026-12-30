// oxlint-disable effecttsgo/node-builtin-import -- makes ids and secrets inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";

import type {
  CabriCodeSandboxTemplate,
  CabriCodeSandboxTemplateCreateInput,
  CabriCodeSandboxTemplateSecret,
  CabriCodeSandboxTemplateUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  type CabriCodeConflictError,
  type CabriCodeForbiddenError,
  type CabriCodeNotFoundError,
  type CabriCodeOrgId,
  CabriCodeSandboxConfig,
  type CabriCodeSandboxTemplateSummary,
  type CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { isCompliancePrincipal } from "../admin/AdminAuth.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isRefusal,
  lockActiveHolder,
  makeRequireOrg,
  makeTransaction,
  notFound,
} from "../admin/guards.ts";
import { webhookUrlProblem } from "../admin/webhookRequest.ts";
import { recordAudit } from "../auth/audit.ts";
import { encryptSecret } from "../auth/secretCrypto.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { placeOf } from "../outboundAddress.ts";
import { sandboxInstances, sandboxTemplates } from "../persistence/schema.ts";
import { parseRepoUrl } from "./repositories.ts";
import { templateSecretUse } from "./SandboxDriver.ts";

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError | CabriCodeValidationError;

interface TemplateTarget {
  readonly orgId: CabriCodeOrgId;
  readonly templateId: string;
}

/**
 * What an org lets its members launch, and where. A signing secret is in the answer that makes it
 * and nowhere else.
 */
export class SandboxTemplates extends Context.Service<
  SandboxTemplates,
  {
    readonly list: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<ReadonlyArray<CabriCodeSandboxTemplate>, ReadError>;
    readonly create: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeSandboxTemplateCreateInput,
    ) => Effect.Effect<CabriCodeSandboxTemplateSecret, WriteError>;
    readonly update: (
      caller: AdminCaller,
      target: TemplateTarget,
      input: CabriCodeSandboxTemplateUpdateInput,
    ) => Effect.Effect<CabriCodeSandboxTemplate, WriteError>;
    readonly rotateSecret: (
      caller: AdminCaller,
      target: TemplateTarget,
    ) => Effect.Effect<CabriCodeSandboxTemplateSecret, WriteError>;
    /** Refused while any of its sandboxes is active: only the template can stop them. */
    readonly delete: (
      caller: AdminCaller,
      target: TemplateTarget,
    ) => Effect.Effect<void, WriteError>;
  }
>()("@cabricode/cloud/sandboxes/SandboxTemplates") {}

/** They count against the limits, and the provisioner still has something to stop. */
export const isActiveSandbox = inArray(sandboxInstances.status, [
  "provisioning",
  "running",
  "stopping",
]);

const ConfigJson = Schema.fromJsonString(CabriCodeSandboxConfig);
export const parseConfig = Schema.decodeSync(ConfigJson);
const formatConfig = Schema.encodeSync(ConfigJson);

type TemplateRow = typeof sandboxTemplates.$inferSelect;

const toTemplate = (row: TemplateRow): CabriCodeSandboxTemplate => ({
  id: row.id,
  orgId: row.orgId as CabriCodeOrgId,
  name: row.name,
  slug: row.slug,
  description: row.description,
  driver: row.driver,
  provisionerUrl: row.provisionerUrl,
  config: parseConfig(row.configJson),
  maxConcurrentPerUser: row.maxConcurrentPerUser,
  maxConcurrentPerOrg: row.maxConcurrentPerOrg,
  defaultGrantAccessLevel: row.defaultGrantAccessLevel,
  enabled: row.enabled,
  createdByUserId: row.createdByUserId,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

export const toTemplateSummary = (row: TemplateRow): CabriCodeSandboxTemplateSummary => {
  const { envDefaults: _, ...config } = parseConfig(row.configJson);
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    config,
    maxConcurrentPerUser: row.maxConcurrentPerUser,
    maxConcurrentPerOrg: row.maxConcurrentPerOrg,
    defaultGrantAccessLevel: row.defaultGrantAccessLevel,
  };
};

export const selectTemplates = (tx: CloudDb.CloudDatabase, orgId: string) =>
  tx
    .select()
    .from(sandboxTemplates)
    .where(eq(sandboxTemplates.orgId, orgId))
    .orderBy(asc(sandboxTemplates.name), asc(sandboxTemplates.id));

export const layer = Layer.effect(
  SandboxTemplates,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { authSecret, publicOrigin } = yield* CloudConfig.CloudConfig;
    const requireOrg = makeRequireOrg(db);
    const runTransaction = makeTransaction(db);
    const reach = { loopback: placeOf(new URL(publicOrigin)) === "loopback" };

    const transaction = <A>(operation: string, body: (tx: CloudDb.CloudDatabase) => Promise<A>) =>
      runTransaction(operation, body).pipe(
        Effect.catchIf(
          (error): error is CloudDb.CloudDbError =>
            CloudDb.isUniqueViolation(error, "cabricode_sandbox_templates_slug"),
          () => Effect.fail(conflict("Another template has this slug. Choose a different one.")),
        ),
      );

    /** The config in the form that is kept, once the address and the repositories are fine. */
    const checkInput = Effect.fnUntraced(function* ({
      provisionerUrl,
      config,
    }: Pick<CabriCodeSandboxTemplateUpdateInput, "provisionerUrl" | "config">) {
      const problem =
        provisionerUrl === undefined
          ? undefined
          : webhookUrlProblem(provisionerUrl, reach, "provisioner");
      if (problem !== undefined) return yield* invalid(problem);
      if (!config?.allowedRepos) return config;
      const allowedRepos: Array<string> = [];
      for (const repo of config.allowedRepos) {
        const parsed = parseRepoUrl(repo);
        if (parsed === undefined) {
          return yield* invalid(`"${repo}" is not a complete https:// address without a password.`);
        }
        allowedRepos.push(parsed);
      }
      return { ...config, allowedRepos };
    });

    const newSecret = (templateId: string) => {
      const signingSecret = `sbxsec_${NodeCrypto.randomBytes(32).toString("base64url")}`;
      return {
        signingSecret,
        secretEncrypted: encryptSecret(
          authSecret,
          templateSecretUse(templateId),
          Redacted.make(signingSecret),
        ),
      };
    };

    /** The address may hold a token of the provisioner's, so the log gets the host alone. */
    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "secret_rotated" | "deleted",
      row: TemplateRow,
      metadata: Readonly<Record<string, unknown>> = {},
    ) =>
      recordAudit(tx, {
        action: `sandbox_template.${action}`,
        orgId: row.orgId,
        actorUserId: caller.principal.userId,
        targetType: "sandbox_template",
        targetId: row.id,
        metadata: {
          name: row.name,
          slug: row.slug,
          driver: row.driver,
          host: new URL(row.provisionerUrl).host,
          enabled: row.enabled,
          ...metadata,
        },
        headers: caller.headers,
      });

    /** The template to change, locked after the org and the caller. */
    const lockTemplate = async (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      { orgId, templateId }: TemplateTarget,
    ) => {
      const current = await lockActiveHolder(tx, caller, orgId);
      if (isRefusal(current)) return current;
      const [row] = await tx
        .select()
        .from(sandboxTemplates)
        .where(and(eq(sandboxTemplates.id, templateId), eq(sandboxTemplates.orgId, orgId)))
        .for("update");
      return row ?? notFound("Sandbox template");
    };

    return SandboxTemplates.of({
      list: Effect.fn("SandboxTemplates.list")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        const rows = yield* db.run("admin-list-sandbox-templates", (tx) =>
          selectTemplates(tx, orgId),
        );
        const templates = rows.map(toTemplate);
        return isCompliancePrincipal(caller.principal)
          ? templates.map((template) => ({
              ...template,
              provisionerUrl: new URL(template.provisionerUrl).origin,
            }))
          : templates;
      }),

      create: Effect.fn("SandboxTemplates.create")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        const { config: _, ...fields } = input;
        const config = (yield* checkInput(input)) ?? input.config;
        return yield* transaction("admin-create-sandbox-template", async (tx) => {
          const current = await lockActiveHolder(tx, caller, orgId);
          if (isRefusal(current)) return current;
          const id = NodeCrypto.randomUUID();
          const { signingSecret, secretEncrypted } = newSecret(id);
          const [row] = await tx
            .insert(sandboxTemplates)
            .values({
              ...fields,
              id,
              orgId,
              secretEncrypted,
              configJson: formatConfig(config),
              createdByUserId: caller.principal.userId,
            })
            .returning();
          await audit(tx, caller, "created", row!);
          return { template: toTemplate(row!), signingSecret };
        });
      }),

      update: Effect.fn("SandboxTemplates.update")(function* (caller, target, input) {
        yield* requireOrg(caller, target.orgId);
        const config = yield* checkInput(input);
        return yield* transaction("admin-update-sandbox-template", async (tx) => {
          const row = await lockTemplate(tx, caller, target);
          if (isRefusal(row)) return row;
          const before = toTemplate(row);
          const wanted = { ...input, config };
          const changed = Object.entries(wanted).flatMap(([field, value]) =>
            value === undefined || NodeUtil.isDeepStrictEqual(value, Reflect.get(before, field))
              ? []
              : [field],
          );
          if (changed.length === 0) return before;
          const { config: _, ...fields } = input;
          const [updated] = await tx
            .update(sandboxTemplates)
            .set({
              ...fields,
              ...(config && { configJson: formatConfig(config) }),
              updatedAt: sql`now()`,
            })
            .where(eq(sandboxTemplates.id, row.id))
            .returning();
          await audit(tx, caller, "updated", updated!, { changed });
          return toTemplate(updated!);
        });
      }),

      rotateSecret: Effect.fn("SandboxTemplates.rotateSecret")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        return yield* transaction("admin-rotate-sandbox-secret", async (tx) => {
          const row = await lockTemplate(tx, caller, target);
          if (isRefusal(row)) return row;
          const { signingSecret, secretEncrypted } = newSecret(row.id);
          const [updated] = await tx
            .update(sandboxTemplates)
            .set({ secretEncrypted, updatedAt: sql`now()` })
            .where(eq(sandboxTemplates.id, row.id))
            .returning();
          await audit(tx, caller, "secret_rotated", updated!);
          return { template: toTemplate(updated!), signingSecret };
        });
      }),

      delete: Effect.fn("SandboxTemplates.delete")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        yield* transaction("admin-delete-sandbox-template", async (tx) => {
          const row = await lockTemplate(tx, caller, target);
          if (isRefusal(row)) return row;
          const [active] = await tx
            .select({ id: sandboxInstances.id })
            .from(sandboxInstances)
            .where(and(eq(sandboxInstances.templateId, row.id), isActiveSandbox))
            .limit(1);
          if (active) {
            return conflict("Sandboxes of this template are still active. Stop them first.");
          }
          await tx.delete(sandboxTemplates).where(eq(sandboxTemplates.id, row.id));
          await audit(tx, caller, "deleted", row);
          return undefined;
        });
      }),
    });
  }),
);
