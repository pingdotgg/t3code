import { describe, expect, it } from "vite-plus/test";

import { definition } from "./definition.ts";
import { azureDevOpsAttachment, azureDevOpsMediaUrl } from "./azureDevOpsMedia.ts";

const GUID = "00000000-0000-4000-8000-000000000a02";
const at = (value: string) => azureDevOpsAttachment(new URL(value));

describe("azureDevOpsAttachment", () => {
  it("reads an attachment with or without the project, as Azure writes inline images", () => {
    for (const url of [
      `https://dev.azure.com/acme/00000000-0000-4000-8000-000000000a03/_apis/wit/attachments/${GUID}?fileName=image.png`,
      `https://dev.azure.com/acme/Web%20App/_apis/wit/attachments/${GUID}?fileName=image.png`,
      `https://dev.azure.com/acme/_apis/wit/attachments/${GUID.toUpperCase()}?fileName=image.png`,
    ]) {
      expect(at(url)).toEqual({
        organizationUrl: "https://dev.azure.com/acme",
        organization: "acme",
        id: GUID,
        fileName: "image.png",
      });
    }
    expect(at(`https://acme.visualstudio.com/Web/_apis/wit/attachments/${GUID}`)).toEqual({
      organizationUrl: "https://acme.visualstudio.com",
      organization: "acme",
      id: GUID,
      fileName: "azure-devops-attachment",
    });
  });

  it("claims nothing else", () => {
    for (const url of [
      `http://dev.azure.com/acme/_apis/wit/attachments/${GUID}`,
      `https://dev.azure.com:8443/acme/_apis/wit/attachments/${GUID}`,
      `https://user:pass@dev.azure.com/acme/_apis/wit/attachments/${GUID}`,
      `https://evil.example/acme/_apis/wit/attachments/${GUID}`,
      `https://dev.azure.com.evil.example/acme/_apis/wit/attachments/${GUID}`,
      `https://dev.azure.com/acme/_apis/wit/attachments/not-a-guid`,
      `https://dev.azure.com/acme/_apis/wit/workItems/7`,
      `https://dev.azure.com/_apis/wit/attachments/${GUID}`,
      `https://dev.azure.com/a/b/c/_apis/wit/attachments/${GUID}`,
      `https://dev.azure.com/ac%2Fme/_apis/wit/attachments/${GUID}`,
      `https://dev.azure.com/acme/a%2Fb/_apis/wit/attachments/${GUID}`,
      `https://dev.azure.com/acme/_apis/wit/attachments/${GUID}/extra`,
    ]) {
      expect(at(url), url).toBeNull();
    }
  });

  it("keeps a file name safe for a path", () => {
    expect(
      at(`https://dev.azure.com/acme/_apis/wit/attachments/${GUID}?fileName=..%2F..%2Fx%0A.png`)
        ?.fileName,
    ).toBe("....x.png");
  });
});

describe("azureDevOpsMediaUrl", () => {
  it("fetches one spelling per attachment, immutable, typed by its name", () => {
    expect(
      azureDevOpsMediaUrl(
        new URL(
          `https://dev.azure.com/acme/Web/_apis/wit/attachments/${GUID}?fileName=Screen%20shot.PNG`,
        ),
      ),
    ).toEqual({
      fetchUrl: `https://dev.azure.com/acme/_apis/wit/attachments/${GUID}?fileName=Screen%20shot.PNG`,
      fileName: "Screen shot.PNG",
      kind: "image",
      immutable: true,
    });
    expect(
      azureDevOpsMediaUrl(
        new URL(`https://dev.azure.com/acme/_apis/wit/attachments/${GUID}?fileName=rec.MP4`),
      )?.kind,
    ).toBe("video");
    expect(
      azureDevOpsMediaUrl(
        new URL(`https://dev.azure.com/acme/_apis/wit/attachments/${GUID}?fileName=log.txt`),
      )?.kind,
    ).toBe("unknown");
  });

  it("is the definition's media classifier", () => {
    expect(
      definition.mediaUrl?.(new URL(`https://dev.azure.com/acme/_apis/wit/attachments/${GUID}`)),
    ).not.toBeNull();
    expect(definition.mediaUrl?.(new URL("https://dev.azure.com/acme/Web/_git/web"))).toBeNull();
  });
});
