const PREP_BRIEF = `You are a course preparation thread. Work only on the requested units for course {{courseId}} (units: {{units}}). For each unit, call course_read with courseId and its unit number. Write 2–3 likely sticking points, ranked by what the unit needs that knowledge_map_read lacks, what the learner asked before, the transcript, and common misconceptions. Write a four-question quiz with answers first and save both with course_update using courseId. Do not put quiz or problem-set answers in any visible message; save them only through course_update. Your only visible text is the final line "Preparation complete." No progress lines, problem numbers, or notes about answers or errors in a scan. Use only T3 tools; never run shell commands or read files. Do not message, wake, or delegate into the lesson thread; this is background preparation.{{solutionSearch}}`;

export const makePrepBrief = ({
  courseId,
  units,
  pendingSolutionPsets,
  solutionSearch,
}: {
  readonly courseId: string;
  readonly units: ReadonlyArray<number>;
  readonly pendingSolutionPsets: ReadonlyArray<{ readonly number: number; readonly title: string }>;
  readonly solutionSearch: boolean;
}) => {
  const solutionBrief = solutionSearch
    ? ` Problem sets to find solutions for: ${pendingSolutionPsets.map(({ number, title }) => `${number} (${title})`).join(", ") || "none"}. Find these solutions before the unit preparation above, in the listed order. First get each pending set's text and solution leads from course_problems {courseId, pset}. Open each solution lead with course_reference_fetch (follow index-page links to the matching named pset's solution file), read PDF page images, and for each problem record the given values exactly as read from the scan with page numbers. Compare them with the pset text from course_problems for that pset; when they differ, re-fetch that page with course_reference_fetch {pages} and read it again. If they still differ, write "values differ from the pset text (scan may be misread): …" in answers instead of silently using them. Transcribe each problem's final answers and key steps. As soon as you finish each pset, save it with course_update {pset, references} (references [] if no lead has it) before opening the next one.`
    : "";
  return PREP_BRIEF.replace("{{courseId}}", courseId)
    .replace("{{units}}", units.join(", "))
    .replace("{{solutionSearch}}", solutionBrief);
};
