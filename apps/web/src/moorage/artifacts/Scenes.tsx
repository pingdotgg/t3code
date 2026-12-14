import type { Artifact, Scene } from "./sample";
import ended from "./files/ended.svg?url";
import map from "./files/map.svg?url";
import pdf from "./files/pdf.svg?url";
import phone from "./files/phone.svg?url";
import share from "./files/share.svg?url";
import table from "./files/table.svg?url";
import text from "./files/text.svg?url";
import trip from "./files/trip.svg?url";
import { cn } from "~/lib/utils";

const SCENES: Record<Scene, string> = { ended, map, pdf, phone, share, table, text, trip };

/** The small picture of an artifact, in a row, a tile or a menu. */
export function Picture({
  artifact,
  className,
}: {
  readonly artifact: Artifact;
  readonly className?: string;
}) {
  return (
    <img
      alt=""
      loading="lazy"
      src={SCENES[artifact.scene]}
      className={cn("object-cover object-top", className)}
    />
  );
}
