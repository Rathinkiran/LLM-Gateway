import { Column, CreateDateColumn, Entity, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';

@Entity('apps')
export class AppEntity {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('text') name: string;
  @Column('integer', { name: 'requests_per_min' }) requestsPerMin: number;
  @Column('integer', { name: 'tokens_per_min' }) tokensPerMin: number;
  /** USD. PostgreSQL returns numeric as a string. */
  @Column('numeric', { name: 'monthly_budget' }) monthlyBudget: string;
  @Column('boolean', { name: 'cache_enabled', default: true }) cacheEnabled: boolean;
}

@Entity('api_keys')
export class ApiKeyEntity {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid', { name: 'app_id' }) appId: string;
  /** SHA-256 of the key. The key itself is never stored. */
  @Column('text', { name: 'key_hash', unique: true }) keyHash: string;
  /** First characters of the key, so people can tell keys apart. */
  @Column('text') prefix: string;
  @Column('timestamptz', { name: 'expires_at', nullable: true }) expiresAt: Date | null;
  @Column('timestamptz', { name: 'revoked_at', nullable: true }) revokedAt: Date | null;
}

@Entity('models')
export class ModelEntity {
  @PrimaryGeneratedColumn('uuid') id: string;
  /** Name apps use, such as "local-4b". */
  @Column('text', { unique: true }) name: string;
  /** Name the provider uses, such as "qwen3.5:4b". */
  @Column('text', { name: 'upstream_name' }) upstreamName: string;
  @Column('text') provider: string;
  @Column('text') tier: string;
  /** Servers that run this model. Requests are spread over them. */
  @Column('text', { name: 'base_urls', array: true }) baseUrls: string[];
  @Column('integer', { name: 'context_limit' }) contextLimit: number;
  @Column('boolean', { name: 'supports_tools' }) supportsTools: boolean;
  /** Per server. */
  @Column('integer', { name: 'max_slots' }) maxSlots: number;
  /** USD per million tokens. PostgreSQL returns numeric as a string. */
  @Column('numeric', { name: 'input_price' }) inputPrice: string;
  @Column('numeric', { name: 'output_price' }) outputPrice: string;
  @Column('boolean') enabled: boolean;
  /**
   * How sure a small model must be of its first word to keep the request, as a log probability.
   * It only fits the model it was measured on. Empty turns the check off.
   */
  @Column('double precision', { name: 'min_first_logprob', nullable: true }) minFirstLogprob: number | null;
}

export type Status = 'success' | 'error';

/** One row per app request. Holds a hash of the prompt, never its text. */
@Entity('requests')
export class RequestEntity {
  @PrimaryColumn('uuid') id: string;
  /** Empty only for rows saved before apps existed. */
  @Column('uuid', { name: 'app_id', nullable: true }) appId: string | null;
  @Column('text', { name: 'prompt_hash' }) promptHash: string;
  /** Empty if the request was refused before a model was picked. */
  @Column('text', { nullable: true }) tier: string | null;
  @Column('text', { name: 'route_reason' }) routeReason: string;
  /** The model that gave the full answer. Empty if none did. */
  @Column('uuid', { name: 'final_model_id', nullable: true }) finalModelId: string | null;
  @Column('boolean', { name: 'cache_hit' }) cacheHit: boolean;
  @Column('text') status: Status;
  /** Why the request failed. Needed because a request refused by the queue has no attempts. */
  @Column('text', { name: 'error_type', nullable: true }) errorType: string | null;
  @Column('integer', { name: 'input_tokens' }) inputTokens: number;
  @Column('integer', { name: 'output_tokens' }) outputTokens: number;
  @Column('numeric', { name: 'estimated_cost' }) estimatedCost: string;
  /** Includes time spent waiting for a slot. attempts.latency_ms does not. */
  @Column('integer', { name: 'latency_ms' }) latencyMs: number;
  @Column('integer', { name: 'first_token_ms', nullable: true }) firstTokenMs: number | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt: Date;
}

/** One row per model call, including failed ones. */
@Entity('attempts')
export class AttemptEntity {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column('uuid', { name: 'request_id' }) requestId: string;
  @Column('uuid', { name: 'model_id' }) modelId: string;
  /** The server that was called. */
  @Column('text', { nullable: true }) server: string | null;
  @Column('integer', { name: 'attempt_no' }) attemptNo: number;
  /** "unsure" if the model was stopped after its first word, so a larger one could answer. */
  @Column('text') status: Status | 'unsure';
  @Column('text', { name: 'error_type', nullable: true }) errorType: string | null;
  @Column('integer', { name: 'latency_ms' }) latencyMs: number;
  @Column('integer', { name: 'input_tokens' }) inputTokens: number;
  @Column('integer', { name: 'output_tokens' }) outputTokens: number;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt: Date;
}
