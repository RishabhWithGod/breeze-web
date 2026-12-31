// The AI model behind Breezy's live answers. Plug a model in here; nothing else in the app needs to change.
//
// Breezy works without one: getAssistantProvider() returns null, POST /assistant answers { available: false }
// and the web app stays in guide mode (built-in walkthroughs and answers).
//
// To add a model:
//   1. Write a class that implements AssistantProvider (answer() sends `system` and `prompt` to your model and
//      returns its plain-text reply).
//   2. Return it from getAssistantProvider() when its key is set (read the key from process.env).
//   3. Throw AssistantProviderError with the right `kind` when the account fails, so Breezy pauses for a while
//      instead of failing every question, and the ops alert email goes out (see assistant.ts).
import Anthropic from '@anthropic-ai/sdk';

export interface AssistantRequest {
  /** Breezy's instructions: who it is, how long to answer, and the "GUIDE: <id>" convention for walkthroughs. */
  system: string;
  /** The page, role, open items and walkthrough list, then the user's question. */
  prompt: string;
  /** Upper bound for the reply length, in tokens (or your model's equivalent). */
  maxTokens: number;
}

export interface AssistantProvider {
  /** The model's reply as plain text. It may end with a line "GUIDE: <id>" naming one of the listed walkthroughs.
   *  Return '' when the model declines to answer. */
  answer(req: AssistantRequest): Promise<string>;
}

/** not_configured: key missing or refused. no_credit: account out of credit. busy: rate limited. error: anything else. */
export type AssistantFailure = 'not_configured' | 'no_credit' | 'busy' | 'error';

export class AssistantProviderError extends Error {
  constructor(public kind: AssistantFailure, message: string) {
    super(message);
  }
}

/** Claude, behind the AssistantProvider interface above. */
class AnthropicAssistantProvider implements AssistantProvider {
  private client: Anthropic;
  constructor(apiKey: string, private model: string) {
    this.client = new Anthropic({ apiKey });
  }

  async answer(req: AssistantRequest): Promise<string> {
    try {
      const msg = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: req.maxTokens,
        system: req.system,
        output_config: { effort: 'low' },
        fallbacks: 'default',
        betas: ['server-side-fallback-2026-07-01'],
        messages: [{ role: 'user', content: req.prompt }],
      });
      if (msg.stop_reason === 'refusal') return '';
      return msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new AssistantProviderError('not_configured', (e as Error).message);
      if (e instanceof Anthropic.BadRequestError && /credit/i.test((e as Error).message)) throw new AssistantProviderError('no_credit', (e as Error).message);
      if (e instanceof Anthropic.RateLimitError) throw new AssistantProviderError('busy', (e as Error).message);
      throw new AssistantProviderError('error', (e as Error).message);
    }
  }
}

let provider: AssistantProvider | null | undefined;

/** The configured model, or null for guide mode. */
export function getAssistantProvider(): AssistantProvider | null {
  if (provider === undefined) {
    provider = null;
    if (process.env.ANTHROPIC_API_KEY) provider = new AnthropicAssistantProvider(process.env.ANTHROPIC_API_KEY, process.env.CLAUDE_MODEL || 'claude-opus-5-5');
  }
  return provider;
}

/** For tests: use this provider (or null) instead of the configured one. */
export function setAssistantProvider(p: AssistantProvider | null): void {
  provider = p;
}
