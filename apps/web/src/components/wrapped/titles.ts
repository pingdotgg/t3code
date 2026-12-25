import type { WrappedTitle } from "@t3tools/shared/wrappedReport";
import { useGT } from "gt-react";

export function useWrappedTitle(title: WrappedTitle): string {
  const gt = useGT();
  switch (title) {
    case "airTrafficController":
      return gt`Air Traffic Controller`;
    case "middleManager":
      return gt`Middle Manager`;
    case "absenteeBoss":
      return gt`Absentee Boss`;
    case "speedrunner":
      return gt`Speedrunner`;
    case "nightShift":
      return gt`Night Shift`;
    case "openingShift":
      return gt`Opening Shift`;
    case "weekendWarrior":
      return gt`Weekend Warrior`;
    case "remoteWorker":
      return gt`Remote Worker`;
    case "freeAgent":
      return gt`Free Agent`;
    case "regular":
      return gt`Regular`;
  }
}
