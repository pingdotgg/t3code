import { PANELS } from "../panels/registry";
import type { PanelProps } from "../panels/types";

export function PanelGrid(props: PanelProps) {
  return (
    <div className="mt-10 grid gap-10 lg:grid-cols-2">
      {PANELS.map(({ id, Component }) => (
        <Component key={id} {...props} />
      ))}
    </div>
  );
}
