import { EnvironmentId, type PullRequestDetail, type PullRequestRef } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { PullRequestTitleEditor } from "./PullRequestTitleEditor";

it("lays a right-to-left title out right to left, so a long one keeps its opening words", async () => {
  const title = "إصلاح تسجيل الدخول عند انتهاء صلاحية الجلسة في صفحة الإعدادات";
  const detail = {
    title,
    author: { login: "author", name: null, avatarUrl: null },
    viewer: "author",
    capabilities: { edit: { changeRequest: true, comment: true } },
    viewerPermissions: { actions: [] },
  } as unknown as PullRequestDetail;
  await using screen = await render(
    <PullRequestTitleEditor
      environmentId={EnvironmentId.make("environment")}
      reference={{ repository: "owner/repo", number: 1 } as unknown as PullRequestRef}
      pullRequestKey="owner/repo#1"
      detail={detail}
      canWriteSourceControl
    />,
  );
  await expect.element(screen.getByRole("heading", { name: title })).toHaveAttribute("dir", "rtl");
});
