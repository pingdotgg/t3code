import type { ComponentRenderer } from "@openuidev/react-lang";
import { createHubOpenUiLibrary } from "@t3tools/openui/library";

import {
  CalloutRenderer,
  CardRenderer,
  CodeRenderer,
  FactsRenderer,
  ListRenderer,
  StepsRenderer,
  TextRenderer,
} from "./content";
import { ChartRenderer, TableRenderer } from "./data";
import { ButtonRenderer, FormRenderer, TabsRenderer } from "./interactive";

// Fact, Step, Series, Tab and Field are read by the component that holds them, never drawn alone.
const DrawnByParent: ComponentRenderer = () => null;

/** The one library chat draws with: the schemas agents are taught, with this client's renderers. */
export const hubOpenUiLibrary = createHubOpenUiLibrary<ComponentRenderer>({
  Card: CardRenderer,
  Text: TextRenderer,
  List: ListRenderer,
  Table: TableRenderer,
  Facts: FactsRenderer,
  Fact: DrawnByParent,
  Steps: StepsRenderer,
  Step: DrawnByParent,
  Callout: CalloutRenderer,
  Chart: ChartRenderer,
  Series: DrawnByParent,
  Code: CodeRenderer,
  Button: ButtonRenderer,
  Tabs: TabsRenderer,
  Tab: DrawnByParent,
  Form: FormRenderer,
  Field: DrawnByParent,
});
