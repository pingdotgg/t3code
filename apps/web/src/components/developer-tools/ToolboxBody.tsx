import { CodecTool, UuidTool } from "./ConversionTools";
import { CronTool } from "./CronTool";
import { DataStorageTool } from "./DataStorageTool";
import { PasswordTool } from "./PasswordTool";
import { SubnetTool } from "./SubnetTool";
import { TimestampTool } from "./TimestampTool";
import type { DeveloperTool } from "./toolboxStore";

export type InlineDeveloperTool = Exclude<DeveloperTool, "diff">;

function ToolContent({ tool, visible }: { tool: InlineDeveloperTool; visible: boolean }) {
  switch (tool) {
    case "base64":
    case "json":
    case "url":
      return <CodecTool tool={tool} />;
    case "timestamp":
      return <TimestampTool visible={visible} />;
    case "cron":
      return <CronTool />;
    case "uuid":
      return <UuidTool />;
    case "password":
      return <PasswordTool />;
    case "datastore":
      return <DataStorageTool />;
    case "subnet":
      return <SubnetTool />;
  }
}

export default function ToolboxBody({
  tool,
  visible = true,
}: {
  tool: InlineDeveloperTool;
  visible?: boolean;
}) {
  return (
    <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-4">
      <ToolContent tool={tool} visible={visible} />
    </div>
  );
}
