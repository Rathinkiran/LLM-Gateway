/** OpenAI chat request. Fields the gateway does not use are passed through untouched. */
export interface ChatRequest {
  model: string;
  /** Always set by the gateway, from the request or a default. */
  max_tokens: number;
  messages: { role: string; content?: unknown; [key: string]: unknown }[];
  [key: string]: unknown;
}

/** The one reply shape used inside the gateway, whichever model answered. */
export interface ChatResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: unknown[];
  /** Missing when the model did not report it. */
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  [key: string]: unknown;
}

/** One model that can be called. stream() joins this interface in week 3. */
export interface ModelProvider {
  name: string;
  chat(req: ChatRequest, signal: AbortSignal): Promise<ChatResponse>;
}

export type ProviderErrorType =
  | 'rate_limited'
  | 'server_error'
  | 'timeout'
  | 'connection'
  | 'bad_request'
  | 'auth'
  | 'model_not_found'
  | 'invalid_response';

/** Every way a model call can fail, so retry rules can switch on `type` instead of parsing messages. */
export class ProviderError extends Error {
  constructor(
    readonly type: ProviderErrorType,
    message: string,
    readonly retryAfter?: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
