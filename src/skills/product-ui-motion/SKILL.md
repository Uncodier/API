---
name: product-ui-motion
description: Show product behavior on Makinari Canvas using real demonstrations or labeled editable UI reconstructions. Demos SaaS, interfaces de producto, tablas, escritura y conversación.
types: ['design', 'content', 'marketing_campaign', 'task']
---

# Product UI in motion

## Objective
Show the product doing the work. A sentence describing the action is not the action.

## Instructions
1. Prioritize an authorized recording, then an actual screenshot with native overlays, then an illustrative reconstruction only if permitted. If a real demo is mandatory and unavailable, leave that deliverable pending. Do not show sensitive customer data or invent results.
2. For a reconstruction, build a recognizable shell with compact navigation, action area and result region. Use nested HTML flow for shared layout and separate native layers for changing rows, highlights, cursor, panels and confirmation states. Never align columns with repeated spaces, arrows or keyboard glyphs. Use nested widths, flex alignment and gap. Keep useful contrast at viewing size.
3. Direct attention: one input receives focus → typing progresses at word boundaries → pointer arrives before click → pressed state → visible processing → the actual result changes. Do not cover a static screenshot with unrelated explanatory paragraphs. Animate the changed area, keep surrounding UI stable and crop toward the result.
4. Show a specific example consistently across modules: the selected prospect becomes the campaign recipient and conversation partner. A row promotion, filter badge or changed count should be backed by the same evidence. Avoid fake performance claims, generic charts and identical cards.

## Tools
Find recordings and screenshots by name with `get_brand_kit`. Start with `canvas_component_library` recipes `command`, `result_row` or `message`, supplying real `label` and `detail`, stage size and clip times. Adapt the returned fragment to the product rather than using it unchanged. Review the before/action/after frames on one sheet, then request one exact second at reading size. If the preview uses a placeholder, limit judgment to the surrounding layout.

Example 4K search sequence: `command` from 10000–18000ms introduces a focused instruction. Carry the query into the next header. Use `result_row` at 19500ms with the verified name and status in separate cells, then promote the selected row into a chip by 28000ms. Pair a `message` with a newly visible confirmation in a separate layer. Do not place every returned recipe at its default center: arrange a grid, vary x/y, adjust each y key accordingly, and avoid repeated-space columns. Inspect Chrome overflow, clipping and contrast hints. Shorten or reflow copy rather than hiding overflow. Compare the changed region at reading size.

## Artifacts
Preserve source bindings and offsets. Distinguish recorded, screenshot-based, simulated and missing scenes in the user-facing report. Never claim a real product action took place.