---
name: motion-composition
description: Choreograph Makinari Canvas motion, scene continuity, depth planes, timing and transitions. Movimiento, ritmo, convergencia, paralaje y montaje.
types: ['design', 'content', 'marketing_campaign', 'task']
---

# Motion composition

## Objective
Animate cause and consequence, not a procession of titles. A pause for reading or a final logo is valuable; constant motion is not the goal.

## Instructions
1. Identify the object that carries the eye across each cut. Write its entry state, trigger, path, reaction and hold. Example: a prospect moves out of a results row, becomes the audience chip, then the campaign starts. Preserve its color and screen position at the handoff.
2. Block the key poses first. Use independent clip-local tracks with anticipation, eased travel, a small settle and an intentional exit or match cut. Keep a stable reference plane. Stagger related objects by depth; don't animate every word. Use `data-keys` with integer t strictly below the clip duration. Hold a property by repeating its last value at the end of the pause.
3. Use the actual stage. On 3840×2160 a native slide-up travels only 24px, about 6px at 960 wide, and a zoom starts at 95%. Use deliberate key poses for large action. A camera push changes size and position around a focal center; scale width and height proportionally and counter-shift x/y. Do not use browser transform animations.
4. Build foreground, subject and distant planes with distinct size, drift, occlusion and timing. A projected stack or parallax is 2.5D. If the brief requires native 3D, use an approved rendered clip or report the gap. Do not silently downgrade it.

## Tools
Use `canvas_component_library` for `converge`, `parallax`, `connection` or `isometric_stack`. Assign tracks to sibling layers, check timing and adapt to real icon aspect ratios. `inspect_canvas_composition` identifies long holds, repeated tiny slides and opening-heavy movement. Inspect each long hold against its narrative job, not a quota. Request `preview_canvas_storyboard` around a risky handoff, e.g. `seconds:[5,5.3,5.6,5.9,6.2,6.5]` for a transition starting at 5s, with the appropriate target/draft. Compare trajectories, legibility and visual anchors; stills cannot verify playback.

Example: a 4K field runs from 0 to 10s. Generate `parallax` for the first 5s and `converge` for the next 5s, both with `count:24`, `width:3840`, `height:2160`, `duration_ms:5000`. For each matching icon, combine its tracks on one 10s layer: offset the second track by 5000ms and replace its initial pose with the end pose of the first track. The first key of every delayed entrance must hold opacity zero **at t=0 and until the delay**. Keep `safe_margin:0.04`; request `overscan:true` only for intentional edge crops. Compare trajectory positions around 4.9, 5, 5.15 and 8.8 seconds. Reject a visible jump or a flash before entrance. Check estimated visible and perceptible motion separately from declared keys.

## Artifacts
An editable sequence of actions. Identify the samples inspected, apparent depth technique and any unverified timing. No implied video export.