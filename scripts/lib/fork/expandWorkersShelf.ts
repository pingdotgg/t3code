import type { Locator, Page } from "playwright-core";

export async function expandWorkersShelfForThread(
  page: Page,
  thread: Locator,
  timeoutMs: number,
): Promise<void> {
  const workersToggle = page.locator('[data-testid="sidebar-workers-shelf-toggle"]');
  await thread.or(workersToggle).first().waitFor({ timeout: timeoutMs });
  if (
    !(await thread.isVisible()) &&
    (await workersToggle.isVisible()) &&
    (await workersToggle.getAttribute("aria-expanded")) === "false"
  ) {
    await workersToggle.click();
  }
}
