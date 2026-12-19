import type { RoutedTool } from '@/app/api/agents/tools/router/assistantProtocol';

/** The workflow requests the capability, never credentials, a generated patch or a new prompt. */
export function canvasTool(request: () => void): RoutedTool {
  return {
    name: 'canvas', effect: 'write',
    description: 'Find, inspect or edit a saved Makinari Canvas: layers, timeline, captions, existing transcripts or editor-confirmed transcription. Always hand off Canvas transcription requests here. Not generative video or a cloud file.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async (args: unknown) => {
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) {
        return { success: false, executed: false, error: 'Call canvas with an empty object.' };
      }
      request();
      return { status: 'requested', saved: false };
    },
  };
}
