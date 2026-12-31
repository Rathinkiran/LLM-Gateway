import { Column, CreateDateColumn, Entity, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';

@Entity('models')
export class ModelEntity {
  @PrimaryGeneratedColumn('uuid') id: string;
  /** Name apps use, such as "local-4b". */
  @Column('text', { unique: true }) name: string;
  /** Name the provider uses, such as "qwen3.5:4b". */
  @Column('text', { name: 'upstream_name' }) upstreamName: string;
  @Column('text') provider: string;
  @Column('text') tier: string;
  @Column('text', { name: 'base_url' }) baseUrl: string;
  @Column('integer', { name: 'context_limit' }) contextLimit: number;
  @Column('boolean', { name: 'supports_tools' }) supportsTools: boolean;
  @Column('integer', { name: 'max_slots' }) maxSlots: number;
  /** USD per million tokens. PostgreSQL returns numeric as a string. */
  @Column('numeric', { name: 'input_price' }) inputPrice: string;
  @Column('numeric', { name: 'output_price' }) outputPrice: string;
  @Column('boolean') enabled: boolean;
}

export type Status = 'success' | 'error';

/** One row per app request. Holds a hash of the prompt, never its text. */
@Entity('requests')
export class RequestEntity {
  @PrimaryColumn('uuid') id: string;
  /** Empty until apps and keys exist (week 2). */
  @Column('uuid', { name: 'app_id', nullable: true }) appId: string | null;
  @Column('text', { name: 'prompt_hash' }) promptHash: string;
  @Column('text') tier: string;
  @Column('text', { name: 'route_reason' }) routeReason: string;
  /** The model that answered. Empty if none did. */
  @Column('uuid', { name: 'final_model_id', nullable: true }) finalModelId: string | null;
  @Column('boolean', { name: 'cache_hit' }) cacheHit: boolean;
  @Column('text') status: Status;
  @Column('integer', { name: 'input_tokens' }) inputTokens: number;
  @Column('integer', { name: 'output_tokens' }) outputTokens: number;
  @Column('numeric', { name: 'estimated_cost' }) estimatedCost: string;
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
  @Column('integer', { name: 'attempt_no' }) attemptNo: number;
  @Column('text') status: Status;
  @Column('text', { name: 'error_type', nullable: true }) errorType: string | null;
  @Column('integer', { name: 'latency_ms' }) latencyMs: number;
  @Column('integer', { name: 'input_tokens' }) inputTokens: number;
  @Column('integer', { name: 'output_tokens' }) outputTokens: number;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt: Date;
}
