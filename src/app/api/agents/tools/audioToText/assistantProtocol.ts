import { prepareAssistantTranscription } from '@/lib/services/ai/assistant-transcription';
import { fetchAudioBuffer } from '@/lib/services/ai/transcribeAudio';

export interface AudioToTextToolParams {
  audio_url: string;
}

export function audioToTextTool(site_id: string) {
  return {
    name: 'audio_to_text',
    description: 'Converts an audio file from a given URL to text using AI. Supported formats: mp3, mp4, mpeg, mpga, m4a, wav, or webm. Use this to transcribe voice notes, audio files, or extract text from videos.',
    parameters: {
      type: 'object',
      properties: {
        audio_url: {
          type: 'string',
          description: 'The valid public URL of the audio file to transcribe.'
        }
      },
      required: ['audio_url']
    },
    execute: async (args: AudioToTextToolParams) => {
      try {
        const transcription = await prepareAssistantTranscription(site_id, false);
        const { buffer, contentType } = await fetchAudioBuffer(args.audio_url);
        const result = await transcription.run({buffer,contentType});

        if (!result.success || !result.text) {
          throw new Error(result.error || 'Unknown error occurred during transcription');
        }

        return {
          success: true,
          text: result.text
        };
      } catch {
        return {
          success: false,
          error: 'Audio transcription could not be confirmed. Check usage before retrying.'
        };
      }
    }
  };
}
