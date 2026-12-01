import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "@/App";
import { bootstrapConnPanel } from "@/bridge";
import "@/index.css";

bootstrapConnPanel();

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
