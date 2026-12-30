---
name: canvas-design
description: Art direction and visual review for Makinari Canvas. Diseño gráfico, composición, carteles, anuncios, infografías y escenas con capas editables, HTML interno y SVG.
types: ['design', 'content', 'task', 'marketing_campaign', 'develop']
---

# Art direction for Makinari Canvas

## Objective
Make a composed frame that reads at viewing size, not a web page squeezed into a slide. Preserve editability, truth and brand. Use `makinari-canvas` for permissions, revision reads and saves. Add the storyboard and continuity guidance of `motion-design-html` for motion. This skill grants no tools, charges, asset access or saves. Never send source to a separate HTML inspector.

## Instructions
1. Identify the audience, takeaway, real copy/assets, destination, stage dimensions, duration and requested scope. For small changes preserve the composition. For redesign, decide what the eye should notice first, second and last. Pick a visual idea specific to the subject, not a preset. Use existing brand choices or `ui-ux-design` principles when appropriate, not website navigation or dashboard chrome.
2. Set a background, ink and meaningful accent, one or two type families with fallbacks, a headline/body/label scale, stroke weight and a spacing unit. Start with margins around 6% of the shorter edge, then account for platform overlays, subtitles and optical balance. Size type for the final display; test longest real lines and accents. Use strong size contrast before adding effects. Reserve a quiet area. Avoid identical cards, tiny badges, default neon and decoration without a job.
3. Choose a structure, not a template. A portrait campaign could use a large cropped product off-axis and a short aligned headline in the quiet area. For an explainer, show the mechanism with paths and adjacent labels. For a comparison, align values to a common baseline with one accent for the difference. For a vertical story, redesign the reading path rather than shrinking a landscape layout. Never invent facts, logos or metrics.
4. For motion, map each beat to a time interval, focal subject, visual change and reading hold. Show a transformation, not a chain of headings. Keep one spatial anchor across cuts. Align overlays to actual speech and leave the opening frame legible. Use composition ms for `data-in` inclusive / `data-out` exclusive, clip-local ms for `data-keys`, e.g. `data-keys='[{"t":400,"x":100,"ease":"ease-out"}]'`. Keep keys inside the clip. Use `data-enter="slide-up" data-enter-ms="400"` for simple motion. No CSS keyframes.

### Choose the right primitive
- Preserve the one `<main class="cv-stage" data-cv-runtime="1" data-width="…" data-height="…" data-duration-ms="…">`. Its direct `.cv-layer` children own position, size, stacking in source order, timing, locks and motion. Use unique `data-layer-id`, not just `id`. Use `.cv-box` for fields/rules, `.cv-text` with a single plain text slot for independent editable copy. Keep media on their original managed layers with bindings, trims and locks intact. Do not flatten the whole scene into one element.
- Use `.cv-html` for related items that should flow and animate **together**: a price and unit, an editorial byline, or a label with a symbol. Put `display:flex`, `gap`, `align-items`, sizing and wrapping on a **nested** div. Use normal block flow for vertical stacks. Inline child geometry avoids global stylesheet rules disabling inspector edits. Use nested `span`, `strong`, `p` with explicit margins and optional unique `data-element-id`. Split anything needing its own timing or inspector into a sibling layer.
- Use inline `<svg width="100%" height="100%" viewBox="0 0 … …">` inside a `.cv-svg` or HTML layer for custom shapes, charts, paths and illustrations. Use plain fills/strokes, `g`, `path`, `rect`, `circle`, `line`, `polygon`; put editable labels on native layers. Animate separate parts as layers, not SVG scripts or SMIL.
- Runtime 1 is a filtered projection. Keep `--x`, `--y`, `--w`, `--h` inline in px on roots, `--rotate` in deg and `--opacity` numeric. Use explicit color, font-size, font-family (unquoted), font-weight and line-height. Use solid colors and individual border properties. Only flat simple selectors; no scripts, external URLs, iframes, CSS variables for theme, pseudo-elements, gradients, font shorthand, grid templates, flex-direction, CSS transforms, comments or @ rules. Do not rely on a full browser or convert workspace work into a standalone HTML file.

### Example: grouped HTML, independent title and timed vector (adapt, do not clone)
```html
<main class="cv-stage" data-cv-runtime="1" data-width="1200" data-height="800" data-duration-ms="5000" data-fps="30">
  <div class="cv-layer cv-box" data-layer-id="paper" data-in="0" data-out="5000" style="--x:0px;--y:0px;--w:1200px;--h:800px;background:#F5F0E6"></div>
  <div class="cv-layer cv-svg" data-layer-id="orbit" data-in="0" data-out="5000" data-enter="zoom" data-enter-ms="600" style="--x:640px;--y:65px;--w:670px;--h:670px"><svg width="100%" height="100%" viewBox="0 0 670 670"><circle cx="335" cy="335" r="327" fill="#B93B22"/><path d="M0 335 Q335 20 670 335 Q335 650 0 335" fill="none" stroke="#F5F0E6" stroke-width="6"/></svg></div>
  <div class="cv-layer cv-html" data-layer-id="section" data-in="0" data-out="5000" style="--x:72px;--y:86px;--w:520px;--h:44px;color:#24221F;font-size:24px;font-family:Arial,sans-serif;font-weight:700;line-height:1.2"><div style="display:flex;align-items:center;gap:18px"><span style="display:block;width:46px;height:5px;background:#B93B22"></span><span data-element-id="topic">ASTRONOMÍA</span></div></div>
  <div class="cv-layer cv-text" data-layer-id="title" data-in="0" data-out="5000" style="--x:68px;--y:290px;--w:560px;--h:270px;color:#24221F;font-size:106px;font-family:Georgia,serif;font-weight:400;line-height:1.03">Mecánica celeste</div>
</main>
```

## Tools
Use the current `tools` schema. Read the authorized revision before edits. For visual work use `preview_canvas` if available, alone in a batch, **before** `write_on_canvas`:
- Request one explicit composition `second` per call, not a range, frame number, implicit playhead or milliseconds. Use at most three decimals. Require `0 <= second < duration_ms/1000`. Honor the requested instant. If the user refers to an unclear moment, ask which second; for your own QA select a meaningful hold (e.g. 2.5 s), or 0 for a static design. Never silently change an invalid time.
- For saved work send `canvas_id`, `version`, `second`. For an edit add the exact proposed `changes` against that original or `html` for complete replacement, not both. For an authorized new design use only `html` and `second`. A preview never advances the version. Never use it to bypass a read or retry a write.
- Inspect the attached image, not the JSON. At thumbnail scale, what dominates? At reading size check clipping, contrast, alignment, collisions, safe margins and whether graphics actually explain the copy. Fix the biggest issue and recheck the **same second** against the original revision. Use a remaining check for a risky transition if useful. At most three requests per turn; no automatic retries if unavailable. No unrelated work between a request and its image.

## Artifacts
Save the corrected source once when authorized, verify the receipt and distinguish draft review from saved revision. Report the exact inspected seconds and any limitations. A placeholder is not an image or video observation, fonts may differ, and one still cannot verify playback. Without attached pixels say the review was structural only. For critique alone do not save.