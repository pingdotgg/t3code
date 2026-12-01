import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "@/App";
import { panel } from "@/panel";
import { connectConnPanel } from "@conn/panel-sdk";
import "@/index.css";

// Before the first render: Conn may already have queued theme, context and bridge calls.
const client = connectConnPanel(panel);
document.title = panel.definition.name;

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App client={client} />
    </StrictMode>,
  );
}
