import { createContext, use } from "react";

export const StoryLocaleContext = createContext("en");

/** The locale of the story's dates, numbers and hours: the UI language with the viewer's region and clock. */
export const useStoryLocale = () => use(StoryLocaleContext);
