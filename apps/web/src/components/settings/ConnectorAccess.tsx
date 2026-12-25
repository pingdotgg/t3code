import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { Connector } from "@t3tools/contracts/connectors";
import type { BoundaryPolicyMode } from "@t3tools/contracts/decisionQueue";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { ChevronDownIcon } from "lucide-react";

import { decisionQueueEnvironment } from "~/state/decisionQueue";
import { useProjects } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const MODE_LABELS: Readonly<Record<BoundaryPolicyMode, string | Msg>> = {
  "ask-before-changes": msg("Read, and ask before changes"),
  "owner-review": msg("Ask before every change"),
  "read-only": msg("Only read"),
  "full-access": msg("Everything, without asking"),
  off: msg("Nothing"),
};
/** T4 knows which of Google's tools reach other people, so only those need asking. */
const GOOGLE_ASK_LABEL = msg("Read and draft, and ask before sending");
const OFFERED: ReadonlyArray<BoundaryPolicyMode> = [
  "ask-before-changes",
  "read-only",
  "full-access",
];

/** What agents may do with a connector, and the projects they may use it in. */
export function ConnectorAccess({
  environmentId,
  connector,
}: {
  readonly environmentId: EnvironmentId;
  readonly connector: Connector;
}) {
  const gt = useGT();
  const messages = useMessages();
  const policies = useEnvironmentQuery(
    decisionQueueEnvironment.policies({ environmentId, input: {} }),
  ).data?.policies;
  const canChange = useAtomValue(decisionQueueEnvironment.setPolicy.permissionAtom(environmentId));
  const setPolicy = useAtomCommand(decisionQueueEnvironment.setPolicy, {
    label: "change connector access",
  });
  const inEnvironment = useProjects().filter((project) => project.environmentId === environmentId);
  if (!canChange || policies === undefined) return null;

  const rules = policies.filter(
    (rule) => rule.targetKind === "connector" && rule.targetId === connector.id,
  );
  const mode = rules.find((rule) => rule.scope === "personal")?.mode ?? "ask-before-changes";
  const isOff = (projectId: ProjectId) =>
    rules.some((rule) => rule.companyId === projectId && rule.mode === "off");
  // A company's rule covers its codebases and child projects. One of those is listed only while
  // it is off by itself, from before it joined, so it can be turned on again.
  const projects = inEnvironment
    .filter(
      ({ id, companyProjectId }) =>
        isOff(id) || !inEnvironment.some((project) => project.id === companyProjectId),
    )
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const usedIn = projects.filter((project) => !isOff(project.id)).length;
  const labelOf = (value: BoundaryPolicyMode) =>
    messages(
      value === "ask-before-changes" && connector.source._tag === "google"
        ? GOOGLE_ASK_LABEL
        : MODE_LABELS[value],
    );
  const change = (next: BoundaryPolicyMode, projectId: ProjectId | null) =>
    void setPolicy({
      environmentId,
      input: {
        scope: projectId === null ? "personal" : "company",
        companyId: projectId,
        targetKind: "connector",
        targetId: connector.id,
        mode: next,
      },
    });

  return (
    <div className="mt-2 mb-1.5 flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground sm:ps-11">
      <span aria-hidden>
        <T>What agents can do</T>
      </span>
      <div className="w-fit max-w-full">
        <Select
          value={mode}
          onValueChange={(value) => {
            if (value !== null) change(value, null);
          }}
        >
          <SelectTrigger
            size="compact"
            aria-label={gt`What agents can do with ${{ name: connector.name }}`}
          >
            <SelectValue>{labelOf(mode)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {(OFFERED.includes(mode) ? OFFERED : [mode, ...OFFERED]).map((value) => (
              <SelectItem key={value} value={value}>
                {labelOf(value)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {projects.length > 1 || usedIn < projects.length ? (
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="xs"
                variant="outline"
                aria-label={gt`Projects that can use ${{ name: connector.name }}`}
              />
            }
          >
            {usedIn === projects.length ? (
              <T>In all projects</T>
            ) : (
              gt`In ${{ count: usedIn }} of ${{ total: projects.length }} projects`
            )}
            <ChevronDownIcon aria-hidden className="size-3.5 opacity-70" />
          </MenuTrigger>
          <MenuPopup align="start">
            {projects.map((project) => (
              <MenuCheckboxItem
                key={project.id}
                indicatorPlacement="end"
                checked={!isOff(project.id)}
                closeOnClick={false}
                // On sets no limit of its own: the rule for everywhere still holds here.
                onCheckedChange={(checked) => change(checked ? "full-access" : "off", project.id)}
              >
                {project.title}
              </MenuCheckboxItem>
            ))}
          </MenuPopup>
        </Menu>
      ) : null}
    </div>
  );
}
