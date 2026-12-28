import { fitImageAttachmentSize } from "@t3tools/client-runtime/image-attachment-size";
import { fitLocalAcpIcon } from "@t3tools/client-runtime/provider-instance-settings";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import { T, useGT } from "gt-react";
import { useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { Button } from "../ui/button";
import { ProviderTitleIcon } from "./ProviderInstanceParts";
import { SettingsRow } from "./settingsLayout";

async function thumbnail(file: File) {
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    return await fitLocalAcpIcon((edge) => {
      const size = fitImageAttachmentSize(image, edge) ?? image;
      canvas.width = size.width;
      canvas.height = size.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas unavailable");
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/png");
    });
  } finally {
    image.close();
  }
}

export function LocalAcpIconPicker(props: {
  readonly instance: ProviderInstanceConfig;
  readonly disabled: boolean;
  readonly onCommit: (value: string | undefined) => Promise<boolean>;
}) {
  const gt = useGT();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const commit = useStableCallback((value: string | undefined) =>
    props.disabled || !input.current ? false : props.onCommit(value),
  );
  const save = async (file: File | undefined) => {
    setBusy(true);
    setFailed(false);
    try {
      await commit(file ? await thumbnail(file) : undefined);
    } catch {
      setFailed(true);
    }
    setBusy(false);
  };
  const disabled = busy || props.disabled;
  return (
    <SettingsRow
      title={<T>Icon</T>}
      description={failed ? <span role="alert">{gt`This image could not be loaded.`}</span> : null}
      control={
        <div className="flex items-center gap-2">
          <ProviderTitleIcon instance={props.instance} />
          <input
            ref={input}
            hidden
            type="file"
            accept="image/png,image/jpeg,image/webp"
            disabled={disabled}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (file) void save(file);
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => input.current?.click()}
          >
            {gt`Choose icon`}
          </Button>
          {props.instance.localAcpIcon ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={disabled}
              onClick={() => void save(undefined)}
            >
              <T>Reset</T>
            </Button>
          ) : null}
        </div>
      }
    />
  );
}
