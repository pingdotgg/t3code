import { useGT } from "gt-react";
import { LayersIcon } from "lucide-react";
import type {
  CommandPaletteGroup,
  CommandPaletteActionItem,
} from "../../components/CommandPalette.logic";
import { useWorkstreams } from "./hooks";
import { useWorkstreamNavigation } from "./Chrome";
export function useWorkstreamPaletteGroups(query: string): readonly CommandPaletteGroup[] {
  const data = useWorkstreams();
  const go = useWorkstreamNavigation();
  const gt = useGT();
  if (!data.enabled) return [];
  const items: CommandPaletteActionItem[] = [
    {
      kind: "action" as const,
      value: "mtalk-workstreams",
      title: gt`Go to Workstreams`,
      searchTitle: gt`Workstreams`,
      searchTerms: ["workstreams"],
      icon: <LayersIcon />,
      run: () => go(),
    },
    ...data.workstreams.map((w): CommandPaletteActionItem => ({
      kind: "action",
      value: `mtalk-workstream:${w.name}`,
      title: gt`Open workstream: ${{ name: w.name }}`,
      searchTitle: w.name,
      searchTerms: [w.name],
      icon: <LayersIcon />,
      run: () => go(w.name),
    })),
  ].filter((i) => `${i.title} ${i.searchTitle}`.toLowerCase().includes(query.toLowerCase()));
  return items.length ? [{ value: "mtalk-workstreams", label: gt`Workstreams`, items }] : [];
}
