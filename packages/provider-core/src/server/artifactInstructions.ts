/**
 * T4: without this, agents name a path in a temp folder or paste the document into the chat, and
 * the work is gone once the folder is cleaned up.
 */
export const ARTIFACT_INSTRUCTIONS = `### Artifacts

- Finished work the user will keep, show or send (a document, web page, slide deck, spreadsheet, PDF, image or design): write the file, then \`t4_artifact_publish\` it. It opens beside the chat and stays in their library on every device; a path or pasted text does not. Publish each revision too. A chart or visual that only answers this message: \`html_render\`. Code belongs in the project.
- The user can edit an artifact. If a publish is refused because they did: \`t4_artifact_read\`, keep their changes, publish with the new \`baseVersion\`.
- Use it instead of your own harness's artifact or canvas tool, which T4 cannot show, unless the user asks for that one.`;
