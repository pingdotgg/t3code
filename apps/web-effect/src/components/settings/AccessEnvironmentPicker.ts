import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { textDirection } from "@t3tools/shared/textDirection";

import { Select } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";
import { MachineIcon } from "./AgentsMachineIcon.ts";

const ALL = "";

export interface AccessCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly address: string;
  readonly connected: boolean;
}

/**
 * apps/web's AccessScopeSentence on Sharing & access, shown when there are several
 * environments: All environments, or one of them. Two machines with one name are told apart by
 * host, as its scope labels are.
 */
export const AccessEnvironmentPicker = <Msg>(
  h: Html.H<Msg>,
  m: M,
  options: {
    readonly candidates: ReadonlyArray<AccessCandidate>;
    /** Null shows every environment's clients. */
    readonly selected: EnvironmentId | null;
    readonly open: boolean;
    readonly onOpen: () => Msg;
    readonly onClose: () => Msg;
    readonly onPick: (environmentId: EnvironmentId | null) => Msg;
  },
) => {
  const { candidates } = options;
  const nameOf = (candidate: AccessCandidate) =>
    candidates.some(
      (other) => other.environmentId !== candidate.environmentId && other.label === candidate.label,
    )
      ? `${candidate.label} · ${candidate.address}`
      : candidate.label;
  const allLabel = m(msg("All environments"));
  const items = [
    { value: ALL, label: allLabel },
    ...candidates.map((candidate) => ({
      value: candidate.environmentId,
      label: nameOf(candidate),
    })),
  ];
  const selected = candidates.find((candidate) => candidate.environmentId === options.selected);
  return h.div.class("flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground").children(
    h.span.class("shrink-0").children(m(msg("Showing access for"))),
    Select.Root(h, {
      key: "access-environment",
      props: {
        open: options.open,
        items,
        value: options.selected ?? ALL,
        alignItemWithTrigger: false,
      },
      onEmit: Select.events(h, {
        onOpen: options.onOpen,
        onClose: options.onClose,
        onPick: (value) => {
          if (value === ALL) return options.onPick(null);
          const picked = candidates.find((candidate) => candidate.environmentId === value);
          return picked === undefined ? undefined : options.onPick(picked.environmentId);
        },
      }),
      view: (select) =>
        h.div.class("contents").children(
          Select.Trigger(h, select, {
            size: "sm",
            width: "w-auto max-w-72",
            icon:
              selected === undefined ? Icons.layers(h, 14) : MachineIcon(h, selected.machine, 14),
            dir: selected === undefined ? undefined : textDirection(nameOf(selected)),
          }).attr("aria-label", m(msg("Environment"))),
          Select.Content(h, select, {
            children: [
              Select.Item(h, select, {
                value: ALL,
                label: allLabel,
                icon: Icons.layers(h, 14),
                trailing: null,
              }).key(ALL),
              ...candidates.map((candidate) =>
                Select.Item(h, select, {
                  value: candidate.environmentId,
                  label: nameOf(candidate),
                  icon: MachineIcon(h, candidate.machine, 14),
                  trailing: candidate.connected
                    ? null
                    : h.span
                        .class("shrink-0 text-xs text-muted-foreground")
                        .children(m(msg("Offline"))),
                }).key(candidate.environmentId),
              ),
            ],
          }),
        ),
    }),
  );
};
