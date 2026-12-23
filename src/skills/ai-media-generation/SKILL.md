---
name: ai-media-generation
description: Generates images, SVGs, and videos using AI and MCP servers, crafting effective prompts and integrating assets into the codebase.
types: ['design', 'content', 'integration']
---

# SKILL: ai-media-generation

## Objective
Create visual and multimedia assets by interacting with Artificial Intelligence tools via the Model Context Protocol (MCP). Craft effective prompts and properly integrate the generated assets into the application.

## Instructions
1. **Brand Guidelines First (MANDATORY):** Before generating ANY media, you MUST pull the company's **Brand Guidelines** (colors, typography, photography style, tone) from the orchestrator's instructions or `memories`. If none exist, deduce a cohesive visual identity based on the client's industry. NEVER generate generic "stock photo" style images.
2. **MCP Server Usage:**
   - For vector graphics (SVG, PNG, WebP), use MCP servers like **SVGverseAI** or **SVGMaker**.
   - For text-to-image generation, prefer the Makinari public image endpoint before falling back to external tools like FAL AI or Pollinations.
   - For an existing Makinari Canvas, follow `makinari-canvas` and call the authorized operations through `tools` yourself. Use `read_canvas` and `write_on_canvas` for timeline edits, not media generation; preserve the source video. External footage search is a different task.
3. **Effective Prompting (Brand Injection):** Be specific and descriptive. You MUST inject the brand's exact aesthetic into the prompt (e.g., "incorporating deep blue and safety orange accents", "shot in a gritty, high-contrast industrial style", "flat vector illustration matching #FF5500"). For photorealistic images, specify lens type, camera angle, and lighting conditions that align with the brand.
3. **Makinari Media Generation API (Preferred for UI embeds):**
   - Base URL (always absolute — this API lives on the Makinari backend, NOT on the app being built). Use `image`, `icon`, or `video` in the path.
   - Inside the first-party `app.makinari.com` application only, direct image prompt URLs may generate without a signature; Makinari funds those requests.
   - Cached images: `https://backend.makinari.com/api/public/image/prompt/[url_encoded_prompt]?site_id=[site_id]&width=1024&height=1024`
   - Images embedded in an agent-generated site, preview, or deployment require a signed URL for cache-miss generation. Obtain one with an authenticated `POST https://backend.makinari.com/api/public/image/sign` request containing `{ site_id, prompt, width, height }`, then assign the returned `url` to the image `src`.
   - Icons: `https://backend.makinari.com/api/public/icon/prompt/[url_encoded_prompt]?width=256&height=256&bg=transparent` (Icons have no background by default, optionally pass a `bg` param like `bg=solid+white` or `bg=dark+blue`)
   - Video: `https://backend.makinari.com/api/public/video/prompt/[url_encoded_prompt]?duration=5&ratio=16:9`
   - `prompt` must be URL-encoded.
   - Example Image:
     ```tsx
     const response = await fetch(
       'https://backend.makinari.com/api/public/image/sign',
       {
         method: 'POST',
         headers: {
           Authorization: `Bearer ${accessToken}`,
           'Content-Type': 'application/json',
         },
         body: JSON.stringify({
           site_id: siteId,
           prompt: 'a futuristic cityscape',
           width: 800,
           height: 400,
         }),
       },
     );
     const { url } = await response.json();
     // Render <img src={url} alt="Futuristic cityscape at sunset" />
     ```
   - Example Icon:
     ```tsx
     <img
       src="https://backend.makinari.com/api/public/icon/prompt/a%20minimalist%20shopping%20cart%20outline?width=64&height=64&bg=transparent"
       alt="Shopping Cart Icon"
     />
     ```
   - Example Video:
     ```tsx
     <video controls autoplay loop muted>
       <source src="https://backend.makinari.com/api/public/video/prompt/a%20futuristic%20cityscape%20with%20flying%20cars?duration=8&ratio=16:9" type="video/mp4" />
     </video>
     ```
   - Never use a relative `/api/public/...` path inside sandbox apps — that route does not exist there.
   - Never rely on `Origin` or `Referer` to authorize a cache miss. They are only hints for locating already-public cached media and do not authorize billable generation.
4. **Code Integration:**
   - When generating SVGs directly in code (e.g., React components), ensure they are responsive (use `viewBox` instead of fixed `width`/`height`).
   - Optimize generated SVGs by removing unnecessary tags, grouping elements logically (`<g>`), and using CSS classes for repetitive styles.
   - When using AI-generated image URLs, handle loading states and errors (fallbacks) properly in the UI.
   - Always provide descriptive alternative text (`alt`) for generated images to improve accessibility.

## Tools
| Tool | When to use |
| --- | --- |
| `sandbox_write_file` | Save generated SVGs or integrate image URLs into components. |

## Artifacts
- **Produces**: SVG components, image URLs, and integrated media assets.
- **Consumes**: `requirement.instructions` (visual asset specifications).
