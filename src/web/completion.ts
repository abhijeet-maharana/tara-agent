/**
 * One call to an OpenAI-compatible chat completions URL (e.g. Gemini through a gateway), trying each
 * model in order until one answers. Used for speech-to-text (voice.ts) and picking a chat's project
 * (picker.ts): small, fast calls that need no Claude run.
 */
export interface CompletionOptions {
  url: string;
  /** Tried in order until one answers. */
  models: string[];
  apiKey?: string;
}

/** The first model's non-empty answer, or undefined if none answered. */
export async function complete(
  options: CompletionOptions,
  content: unknown,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  for (const model of options.models) {
    try {
      const res = await fetchImpl(options.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
        },
        body: JSON.stringify({ model, messages: [{ role: 'user', content }] }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const text = body.choices?.[0]?.message?.content?.trim();
      if (text) return text;
    } catch {
      // Next model.
    }
  }
  return undefined;
}
