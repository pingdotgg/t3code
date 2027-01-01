import { createContext } from "react";

/** False once a sheet starts closing; its content stays mounted until the dismiss animation ends. */
export const SheetOpenContext = createContext(true);
