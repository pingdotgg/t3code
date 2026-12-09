import {
  REFRESH_CLI_NAME,
  REFRESH_DESKTOP_APP_ID,
  REFRESH_DESKTOP_DEV_SCHEME,
  REFRESH_DESKTOP_SCHEME,
  REFRESH_PRODUCT_NAME,
} from "@t3tools/shared/refreshBrand";
import { T, useGT, Var } from "gt-react";

import { SettingsRow, SettingsSection } from "./settingsLayout";

const UPSTREAM_MIT_LICENSE_TEXT = `MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

export function AboutSettingsNotice() {
  const gt = useGT();

  return (
    <SettingsSection id="unofficial-fork" title={gt`About ${{ product: REFRESH_PRODUCT_NAME }}`}>
      <SettingsRow
        title={gt`Unofficial Fork Notice`}
        description={
          <T>
            Refresh is an unofficial fork based on the MIT-licensed T3 Code source code. It is not
            affiliated with, sponsored by, endorsed by, or maintained by T3 Tools, Inc.
          </T>
        }
      />
      <SettingsRow
        title={gt`Bundle ID`}
        description={<code className="font-mono">{REFRESH_DESKTOP_APP_ID}</code>}
      />
      <SettingsRow
        title={gt`URL protocol`}
        description={
          <T>
            <code className="font-mono">
              <Var>{REFRESH_DESKTOP_SCHEME + "://"}</Var>
            </code>
            {" / "}
            <code className="font-mono">
              <Var>{REFRESH_DESKTOP_DEV_SCHEME + "://"}</Var>
            </code>
          </T>
        }
      />
      <SettingsRow
        title={gt`CLI`}
        description={<code className="font-mono">{REFRESH_CLI_NAME}</code>}
      />
      <div className="px-4 py-3">
        <p className="mb-2 text-xs font-medium text-muted-foreground">
          <T>Upstream MIT License (T3 Tools Inc.)</T>
        </p>
        <pre className="max-h-64 overflow-auto rounded-md border bg-muted/40 p-3 font-mono text-xs whitespace-pre-wrap text-muted-foreground">
          {UPSTREAM_MIT_LICENSE_TEXT}
        </pre>
      </div>
    </SettingsSection>
  );
}
