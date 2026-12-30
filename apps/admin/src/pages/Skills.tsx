import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import type {
  CabriCodeAdminOrg,
  CabriCodeAdminOrgSkill,
  CabriCodeAdminOrgSkillCreateInput,
  CabriCodeAdminOrgSkillUpdateInput,
  CabriCodeAdminTeam,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  CABRICODE_ORG_SKILL_SLUG,
  type CabriCodeOrgId,
  type CabriCodeOrgSkillKind,
  type CabriCodeOrgSkillModelPolicy,
} from "@t3tools/contracts/cabricodeCloud";
import { useMutation, useQuery } from "@tanstack/react-query";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { ConfirmButton } from "../components/ConfirmButton";
import { FormDialog } from "../components/FormDialog";
import { OrgSelect } from "../components/OrgSelect";
import { Page } from "../components/Page";
import { ErrorNotice, QueryState } from "../components/QueryState";
import { KINDS, ORG_WIDE, SkillFields, skillOf } from "../components/skills/SkillFields";
import { Timestamp } from "../components/Timestamp";
import { Alert } from "../components/ui/alert";
import { Badge } from "../components/ui/badge";
import { Checkbox, Input } from "../components/ui/field";
import { SEGMENTED_CHOICE, SEGMENTED_LIST } from "../components/ui/segmented";
import { Select } from "../components/ui/select";
import { Cell, EmptyRow, Table } from "../components/ui/table";
import { toast } from "../components/ui/toast";
import { useOrgFilter } from "../lib/admin";
import { callAdmin } from "../lib/adminApi";
import { orgSkillsQuery, orgsQuery, teamsQuery } from "../lib/queries";

const COLUMNS = ["Name", "Kind", "Scope", "Version", "Model policy", "Updated", "Status", ""];

export const createSkill = (orgId: CabriCodeOrgId, payload: CabriCodeAdminOrgSkillCreateInput) =>
  callAdmin((client) => client.orgSkillsAdmin.create({ params: { orgId }, payload }));
export const updateSkill = (
  orgId: CabriCodeOrgId,
  skillId: string,
  payload: CabriCodeAdminOrgSkillUpdateInput,
) => callAdmin((client) => client.orgSkillsAdmin.update({ params: { orgId, skillId }, payload }));
export const deleteSkill = (orgId: CabriCodeOrgId, skillId: string) =>
  callAdmin((client) => client.orgSkillsAdmin.delete({ params: { orgId, skillId } }));

export interface SkillFilter {
  readonly kind: CabriCodeOrgSkillKind | null;
  /** A team's id, or `ORG_WIDE`. */
  readonly scope: string | null;
  readonly search: string;
}

export const matchingSkills = (
  skills: ReadonlyArray<CabriCodeAdminOrgSkill>,
  { kind, scope, search }: SkillFilter,
) => {
  const wanted = search.trim().toLowerCase();
  return skills.filter(
    (skill) =>
      (kind === null || skill.kind === kind) &&
      (scope === null || (skill.teamId ?? ORG_WIDE) === scope) &&
      [skill.name, skill.slug, skill.description].some((text) =>
        text.toLowerCase().includes(wanted),
      ),
  );
};

export const policySummary = (policy: CabriCodeOrgSkillModelPolicy | null) => {
  if (policy === null) return "Any model";
  const preferred = [policy.preferredProvider, policy.preferredModel].filter(Boolean).join(" / ");
  return [
    preferred && `Prefers ${preferred}`,
    policy.allowedModels?.length && `${policy.allowedModels.length} allowed`,
    policy.blockedModels?.length && `${policy.blockedModels.length} blocked`,
  ]
    .filter(Boolean)
    .join(", ");
};

interface Library {
  readonly org: CabriCodeAdminOrg;
  readonly teams: ReadonlyArray<CabriCodeAdminTeam>;
  readonly readOnly: boolean;
}

function EnabledToggle({
  skill,
  org,
  readOnly,
}: Pick<Library, "org" | "readOnly"> & { readonly skill: CabriCodeAdminOrgSkill }) {
  const save = useMutation({
    mutationFn: (enabled: boolean) => updateSkill(org.id, skill.id, { enabled }),
    onSuccess: ({ enabled }) => toast.success(enabled ? "Skill enabled" : "Skill disabled"),
  });
  const enabled = save.isPending ? save.variables : skill.enabled;
  return (
    <>
      <Checkbox
        role="switch"
        label={enabled ? "Enabled" : "Disabled"}
        aria-label={`Enable ${skill.name}`}
        checked={enabled}
        disabled={readOnly || save.isPending}
        onChange={(event) => save.mutate(event.currentTarget.checked)}
      />
      {save.isError && <ErrorNotice error={save.error} />}
    </>
  );
}

function SkillRow({
  skill,
  org,
  teams,
  readOnly,
}: Library & { readonly skill: CabriCodeAdminOrgSkill }) {
  return (
    <tr>
      <Cell>
        <div className="font-medium whitespace-nowrap">{skill.name}</div>
        <div className="font-mono text-xs whitespace-nowrap text-muted-foreground">
          {skill.slug}
        </div>
        {skill.description && (
          <div className="max-w-xs min-w-48 text-xs text-muted-foreground">{skill.description}</div>
        )}
      </Cell>
      <Cell>
        <Badge>{KINDS.find(({ value }) => value === skill.kind)?.label}</Badge>
      </Cell>
      <Cell>
        <Badge tone={skill.teamId === null ? "neutral" : "warning"}>
          {skill.teamId === null
            ? "Org-wide"
            : (teams.find(({ id }) => id === skill.teamId)?.name ?? "Unknown team")}
        </Badge>
      </Cell>
      <Cell className="tabular-nums">v{skill.version}</Cell>
      <Cell>
        <div className="max-w-48 min-w-32 text-xs wrap-anywhere text-muted-foreground">
          {policySummary(skill.modelPolicy)}
        </div>
      </Cell>
      <Cell className="text-xs text-muted-foreground">
        <Timestamp value={skill.updatedAt} />
      </Cell>
      <Cell>
        <EnabledToggle skill={skill} org={org} readOnly={readOnly} />
      </Cell>
      <Cell>
        {!readOnly && (
          <div className="flex justify-end gap-2">
            <FormDialog
              label="Edit"
              accessibleLabel={`Edit ${skill.name}`}
              size="sm"
              title={`Edit ${skill.name}`}
              description="Machines get the change at their next sync, within 5 minutes."
              submitLabel="Save skill"
              successMessage="Skill saved"
              onSubmit={(fields) => updateSkill(org.id, skill.id, skillOf(fields))}
            >
              <SkillFields skill={skill} teams={teams} />
            </FormDialog>
            <ConfirmButton
              label="Delete"
              accessibleLabel={`Delete ${skill.name}`}
              variant="danger"
              title={`Delete ${skill.name}?`}
              description="It leaves every machine at its next sync. This cannot be undone. To keep it here, disable it instead."
              successMessage="Skill deleted"
              onConfirm={() => deleteSkill(org.id, skill.id)}
            />
          </div>
        )}
      </Cell>
    </tr>
  );
}

function SkillLibrary({
  skills,
  ...library
}: Library & { readonly skills: ReadonlyArray<CabriCodeAdminOrgSkill> }) {
  const { org, teams, readOnly } = library;
  const [filter, setFilter] = useState<SkillFilter>({ kind: null, scope: null, search: "" });
  // shortcut: filters the whole library in the browser; use the API's filters once one holds hundreds.
  const shown = matchingSkills(skills, filter);
  return (
    <>
      <Alert role="note">
        Linked machines copy the enabled ones into{" "}
        <code className="font-mono text-xs wrap-anywhere">
          ~/.cabricode/userdata/org-skills/{org.slug}/
        </code>{" "}
        within 5 minutes. A machine gets the org-wide ones and those of its owner&apos;s teams, and
        an org-owned one also those of the teams it is shared with. Agents do not load them by
        themselves: point them to a file there.
      </Alert>
      {!CABRICODE_ORG_SKILL_SLUG.test(org.slug) && (
        <Alert role="note" tone="warning">
          Machines cannot name a folder after this organization&apos;s slug, so they sync nothing.
          Use at most 63 lowercase letters, digits and dashes.
        </Alert>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <ToggleGroup<string>
          aria-label="Kind"
          className={SEGMENTED_LIST}
          value={[filter.kind ?? "all"]}
          onValueChange={([next]) => {
            // Pressing the chosen one again takes it back.
            const kind = KINDS.find(({ value }) => value === next)?.value ?? null;
            setFilter({ ...filter, kind });
          }}
        >
          {[{ value: "all", plural: "All" }, ...KINDS].map(({ value, plural }) => (
            <Toggle key={value} value={value} className={SEGMENTED_CHOICE}>
              {plural}
            </Toggle>
          ))}
        </ToggleGroup>
        <Select<string | null>
          label="Scope"
          hideLabel
          className="w-44"
          options={[
            { value: null, label: "All scopes" },
            { value: ORG_WIDE, label: "Org-wide" },
            ...teams.map(({ id, name }) => ({ value: id, label: name })),
          ]}
          value={filter.scope}
          onChange={(scope) => setFilter({ ...filter, scope })}
        />
        <div className="w-full sm:w-56">
          <Input
            type="search"
            aria-label="Search skills"
            placeholder="Search skills"
            value={filter.search}
            onChange={(event) => setFilter({ ...filter, search: event.currentTarget.value })}
          />
        </div>
        {!readOnly && (
          <div className="ml-auto">
            <FormDialog
              label="New skill"
              icon={<PlusIcon aria-hidden />}
              variant="primary"
              title="New skill"
              description="A skill, a prompt or an agent profile that the organization shares."
              submitLabel="Create skill"
              successMessage="Skill created"
              onSubmit={(fields) => createSkill(org.id, skillOf(fields))}
            >
              <SkillFields teams={teams} />
            </FormDialog>
          </div>
        )}
      </div>
      <Table label="Skills" columns={COLUMNS}>
        {shown.length === 0 && (
          <EmptyRow columns={COLUMNS.length}>
            {skills.length === 0 ? "No skills yet." : "No skill matches these filters."}
          </EmptyRow>
        )}
        {shown.map((skill) => (
          <SkillRow key={skill.id} skill={skill} {...library} />
        ))}
      </Table>
    </>
  );
}

function OrgSkills({ org }: { readonly org: CabriCodeAdminOrg }) {
  const teams = useQuery(teamsQuery(org.id));
  const skills = useQuery(orgSkillsQuery(org.id));
  const readOnly = org.suspendedAt !== null;
  return (
    <>
      {readOnly && (
        <Alert role="note" tone="warning">
          This organization is suspended, so its skills are read-only and its machines get none.
        </Alert>
      )}
      <QueryState query={teams}>
        {(knownTeams) => (
          <QueryState query={skills}>
            {(rows) => (
              <SkillLibrary org={org} teams={knownTeams} skills={rows} readOnly={readOnly} />
            )}
          </QueryState>
        )}
      </QueryState>
    </>
  );
}

export function SkillsPage() {
  const [filter] = useOrgFilter();
  const orgs = useQuery(orgsQuery);
  return (
    <Page
      title="Skills"
      description="Skills, prompts and agent profiles that an organization shares with its machines."
    >
      <QueryState query={orgs}>
        {(rows) => {
          // Someone who manages a single organization has nothing to choose.
          const org = filter
            ? rows.find(({ id }) => id === filter)
            : rows.length === 1
              ? rows[0]
              : undefined;
          return org ? (
            <OrgSkills key={org.id} org={org} />
          ) : (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed px-3 py-10">
              <p className="text-muted-foreground">Select an organization to manage its skills.</p>
              <OrgSelect />
            </div>
          );
        }}
      </QueryState>
    </Page>
  );
}
