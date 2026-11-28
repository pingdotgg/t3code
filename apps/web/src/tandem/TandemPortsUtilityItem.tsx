import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { RadioTowerIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useSidebar } from "../components/ui/sidebar";

/** The sidebar utility link to the ports page, drawn with the sidebar's own item. */
export function TandemPortsUtilityItem({
  Item,
}: {
  Item: (props: { icon: ReactNode; label: string; onClick: () => void }) => ReactNode;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const { isMobile, setOpenMobile } = useSidebar();
  const handlePortsClick = () => {
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({ to: "/ports" });
  };
  return <Item icon={<RadioTowerIcon />} label={gt("Ports")} onClick={handlePortsClick} />;
}
