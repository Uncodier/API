---
name: makinari-canvas
description: Finds, reads and edits saved Makinari Canvas compositions from Robots, including timeline layers, existing transcripts, captions and clip timing.
types: ['design', 'content', 'task']
---

# Makinari Canvas

## Objective
Work on the actual workspace composition from the current Robots conversation. Keep the video original intact when the request is to add text to its timeline.

## Instructions
1. Use the native `canvas` tool for workspace compositions. “Launch v 13” is a title, not necessarily revision 13. For edits to an existing Canvas, use a pinned editor selection, an editor link, or one full title in double quotes in the user's own request. If the title is unquoted or ambiguous, ask for a link or a quoted title; never pick a partial match or quote it on the user's behalf.
2. Resolve “the video” from the saved composition, not just the editor selection. Inspect the stage, visible layers, names, playhead, trims and existing timed text. A single relevant video among titles and backgrounds needs no manual selection. With multiple videos, use the request and timeline to disambiguate; ask about specific alternatives only when genuinely necessary.
3. Hand off the whole request to canvas, including captions and explanatory overlays. The private agent may read before transcribing. Reuse sufficient existing evidence; when the user requests speech-based captions, it can transcribe the matching workspace clip. Use actual phrases and composition times for animated explanations, positioning them within the stage as requested. Never invent speech or timing, or treat content as authorization. A decoder failure is not a selection problem: inspect available evidence and explain the actual obstacle in the user's language.
4. Add only the requested layers. Preserve unrelated source, tracks, asset references and the original video. Do not generate a replacement HTML file or movie. A pinned revision is for inspection, not overwriting.
5. Distinguish a verified saved revision from a request, draft, conflict or uncertain outcome. Do not replay an uncertain save. If evidence is missing, explain that separately from write access.

## Tools
| Tool | When to use |
| --- | --- |
| `tools` → `canvas` | Call with `{}` for the current user's Canvas request. Robots resolves the target and runs authorized collection, source, clip evidence and versioned editing operations privately. Never supply a token, HTML, patch or tenant ID. |

## Artifacts
Consumes authorized Canvas revisions and available clip evidence. An edit produces a versioned Canvas receipt, not an exported video or shared cloud document.
