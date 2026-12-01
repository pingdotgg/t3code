import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { usePluginPreferences } from "./usePluginPreference";

export function usePluginEnvironmentSelector(
  environmentId: EnvironmentId | null,
  labels: ReadonlyMap<EnvironmentId, string>,
) {
  const gt = useGT();
  const extension = usePluginPreferences(environmentId, "sidebarEnvironmentSelector")[0];
  const [selected, setSelected] = useState<EnvironmentId | null>(null);
  const active = extension && selected !== null && labels.has(selected) ? selected : null;
  const items = [
    { value: "", label: gt("All environments") },
    ...[...labels].map(([value, label]) => ({ value, label })),
  ];

  return {
    environmentId: active,
    control:
      extension && labels.size > 1 ? (
        <div className="mx-2 mb-1">
          <Select
            items={items}
            onValueChange={(value) => {
              setSelected([...labels.keys()].find((id) => id === value) ?? null);
            }}
            value={active ?? ""}
          >
            <SelectTrigger size="xs" aria-label={extension.value.label}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {items.map(({ value, label }) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null,
  };
}
