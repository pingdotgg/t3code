import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./index.css";
import { startTheme } from "./lib/theme";
import { makeRouter } from "./router";

startTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <RouterProvider router={makeRouter()} />
  </StrictMode>,
);
