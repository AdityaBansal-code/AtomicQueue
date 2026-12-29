import { env } from '../../lib/env.js';
import { logger } from '../../lib/logger.js';

const GEMINI_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models';
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_TOKENS = 200;

interface GeminiResponse {
  candidates?: {
    content?: {
      parts?: { text?: string; thought?: boolean }[];
    };
  }[];
}

/**
 * Minimal Gemini REST client for the optional no-show risk note.
 *
 * Flash-Lite defaults to minimal thinking. Leave deprecated sampling
 * parameters unset and cap output; a provider failure never blocks a booking.
 * Keys travel in the request header, not the query string or logs.
 */
export async function generateRiskNote(
  prompt: string,
): Promise<string | null> {
  if (!env.GEMINI_API_KEY) {
    logger.info({ reason: 'missing_key' }, 'no-show scoring: Gemini disabled');
    return null;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(
      `${GEMINI_ENDPOINT}/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': env.GEMINI_API_KEY,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
        }),
        signal: controller.signal,
      },
    );

    if (!response.ok) {
      // API keys, prompt text and provider response bodies aren't diagnostics.
      logger.warn(
        { status: response.status },
        'no-show scoring: Gemini request failed',
      );
      return null;
    }

    const body = (await response.json()) as GeminiResponse;
    const parts = body.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((part) => part.thought !== true && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
      .trim();

    if (!text) {
      logger.info({ reason: 'empty_response' }, 'no-show scoring: Gemini returned no visible text');
      return null;
    }
    return text;
  } catch {
    // Transport exceptions can contain request URLs/credentials. Record only
    // the failure category; caller retains its optional null fallback.
    logger.warn(
      { reason: controller.signal.aborted ? 'timeout' : 'transport_or_invalid_response' },
      'no-show scoring: Gemini call errored',
    );
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
