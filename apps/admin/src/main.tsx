import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./index.css";
import { Loading } from "./components/SessionGate";
import { ToastProvider } from "./components/ui/toast";
import { finishSso } from "./lib/sso";
import { startTheme } from "./lib/theme";
import { makeRouter } from "./router";

startTheme();

const root = createRoot(document.getElementById("root")!);
const renderApp = () =>
  root.render(
    <StrictMode>
      <ToastProvider>
        <RouterProvider router={makeRouter()} />
      </ToastProvider>
    </StrictMode>,
  );

root.render(<Loading label="Signing in…" />);
void finishSso().finally(renderApp);
