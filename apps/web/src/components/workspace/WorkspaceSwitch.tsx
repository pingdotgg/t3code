import { useGT } from "gt-react";
import { ChevronDownIcon, MessageCircleIcon, PanelsTopLeftIcon } from "lucide-react";
import { Button } from "../ui/button";
import {
  Menu,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuTrigger,
} from "../ui/menu";
import { useWorkspaceMode } from "./workspace";

export function WorkspaceSwitch({ workspace = false }: { workspace?: boolean }) {
  const gt = useGT();
  const views = [
    { value: "chat", label: gt`Chat`, icon: MessageCircleIcon },
    { value: "workspace", label: gt`Workspace`, icon: PanelsTopLeftIcon },
  ] as const;
  const current = workspace ? views[1] : views[0];
  return (
    <Menu>
      <MenuTrigger render={<Button size="sm-pill" variant="ghost" />}>
        <current.icon className="size-3.5 text-primary" />
        <span className="text-xs">{current.label}</span>
        <ChevronDownIcon className="size-3 opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end" sideOffset={6}>
        <MenuRadioGroup
          value={current.value}
          onValueChange={(value) => useWorkspaceMode.setState({ enabled: value === "workspace" })}
        >
          {views.map(({ value, label, icon: Icon }) => (
            <MenuRadioItem key={value} value={value} closeOnClick>
              <span className="flex items-center gap-2.5 py-1">
                <Icon
                  className={value === current.value ? "text-primary" : "text-muted-foreground"}
                />
                <span className="flex-1">{label}</span>
                <MenuRadioItemIndicator />
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}
