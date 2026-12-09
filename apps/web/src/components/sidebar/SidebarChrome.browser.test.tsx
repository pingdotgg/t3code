import appCss from "../../index.css?inline";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter } from "./SidebarChrome";

vi.mock("../../state/environments", { spy: true });
vi.mock("./SidebarProviderUpdatePill", () => ({ SidebarProviderUpdatePill: () => null }));
vi.mock("./SidebarUpdatePill", () => ({
  SidebarUpdatePill: () => null,
  SidebarUpdateArchitectureWarning: () => null,
}));

// Breakpoint classes decide whether the rail or the footer shows the page buttons.
function appStyles(): Disposable {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

async function renderFooter(path: string) {
  vi.spyOn(await import("../../state/environments"), "useIssuesSupported").mockReturnValue(true);
  vi.spyOn(await import("../../state/environments"), "usePullRequestsSupported").mockReturnValue(
    true,
  );
  return render(
    <SidebarProvider>
      <SidebarChromeFooter />
    </SidebarProvider>,
    { router: path },
  );
}

describe("sidebar footer", () => {
  it("leaves the page buttons to the rail on wide windows", async () => {
    using _styles = appStyles();
    await page.viewport(1280, 800);
    await using screen = await renderFooter("/");
    await expect.element(screen.getByRole("button", { name: "Board" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("keeps Azure DevOps work items in the phone sheet", async () => {
    using _styles = appStyles();
    await page.viewport(390, 800);
    await using screen = await renderFooter("/");
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await userEvent.click(screen.getByRole("button", { name: "Board" }));
    expect(navigate).toHaveBeenCalledWith({
      to: "/issues",
      search: expect.objectContaining({ host: "dev.azure.com" }),
    });
  });

  it("shows Back on utility pages", async () => {
    using _styles = appStyles();
    await page.viewport(1280, 800);
    await using screen = await renderFooter("/issues");
    using navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(navigate).toHaveBeenCalledWith({ href: "/" });
  });
});
