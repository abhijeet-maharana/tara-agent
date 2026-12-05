import { type CompletionOptions, complete } from './completion.js';

/** Speech-to-text: dashboard voice notes (`POST /voice`). Its models must take `input_audio` (e.g. Gemini). */
export type VoiceOptions = CompletionOptions;

const PROMPT = 'Transcribe this voice note exactly, in the language spoken. Reply with the transcript only.';

/** The words in an audio file (`format` is its extension, e.g. m4a), or undefined if no model managed. */
export function transcribeAudio(
  audio: Buffer,
  format: string,
  options: VoiceOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  return complete(
    options,
    [
      { type: 'text', text: PROMPT },
      { type: 'input_audio', input_audio: { data: audio.toString('base64'), format } },
    ],
    60_000,
    fetchImpl,
  );
}
