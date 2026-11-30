import { z } from 'zod';
import { urlToMarkdownCore } from './core';

const UrlToMarkdownSchema = z.object({
  url: z.string().url().regex(/^https?:\/\//i).describe('The HTTP or HTTPS URL of the webpage to convert to Markdown'),
});

export const urlToMarkdownTool = () => ({
    name: 'url_to_markdown',
    description: 'Read a specified webpage URL and convert its HTML content to Markdown.',
    parameters: UrlToMarkdownSchema,
    execute: async (args: unknown) => {
      // The generic router calls execute directly; validate at the tool boundary.
      const input = UrlToMarkdownSchema.safeParse(args);
      if (!input.success) return { success: false, code: 'INVALID_TOOL_ARGUMENTS',
        executed: false, effectStarted: false, error: 'Provide an HTTP or HTTPS webpage URL.' };
      return urlToMarkdownCore(input.data.url);
    },
  });
