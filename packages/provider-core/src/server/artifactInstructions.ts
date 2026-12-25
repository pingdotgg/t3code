/**
 * T4: without this, agents name a path in a temp folder or paste the document into the chat, and
 * the work is gone once the folder is cleaned up.
 */
export const ARTIFACT_INSTRUCTIONS = `### Artifacts

- Finished work the user will keep, show or send (a document, web page, slide deck, spreadsheet, PDF, image or design): write the file, then \`t4_artifact_publish\` it. It opens beside the chat and stays in their library on every device; a path or pasted text does not. Publish each revision too. A chart or visual that only answers this message: \`html_render\`. Code belongs in the project.
- The user can edit an artifact. If a publish is refused because they did: \`t4_artifact_read\`, keep their changes, publish with the new \`baseVersion\`.
- When the user says "artifact" they mean one of these; \`t4_artifact_read\` finds it by name. Your harness's own artifact or canvas tool, such as Claude's \`Artifact\`, is a different place that T4 cannot show. Use it only when the user names that service.
- Only the user can make a link for other people, with **Share** on the artifact. Tell them that instead of hosting the file elsewhere.`;
