import type { MigrationInterface, QueryRunner } from 'typeorm';

export class Initial1798700000000 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      CREATE TABLE models (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL UNIQUE,
        upstream_name text NOT NULL,
        provider text NOT NULL,
        tier text NOT NULL,
        base_url text NOT NULL,
        context_limit integer NOT NULL,
        supports_tools boolean NOT NULL,
        max_slots integer NOT NULL,
        input_price numeric(12, 6) NOT NULL,
        output_price numeric(12, 6) NOT NULL,
        enabled boolean NOT NULL DEFAULT true
      )`);
    await db.query(`
      CREATE TABLE requests (
        id uuid PRIMARY KEY,
        app_id uuid,
        prompt_hash text NOT NULL,
        tier text NOT NULL,
        route_reason text NOT NULL,
        final_model_id uuid REFERENCES models (id),
        cache_hit boolean NOT NULL DEFAULT false,
        status text NOT NULL,
        input_tokens integer NOT NULL,
        output_tokens integer NOT NULL,
        estimated_cost numeric(16, 10) NOT NULL,
        latency_ms integer NOT NULL,
        first_token_ms integer,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await db.query(`
      CREATE TABLE attempts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        request_id uuid NOT NULL REFERENCES requests (id) ON DELETE CASCADE,
        model_id uuid NOT NULL REFERENCES models (id),
        attempt_no integer NOT NULL,
        status text NOT NULL,
        error_type text,
        latency_ms integer NOT NULL,
        input_tokens integer NOT NULL,
        output_tokens integer NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (request_id, attempt_no)
      )`);
    await db.query(`CREATE INDEX requests_app_created ON requests (app_id, created_at)`);
    await db.query(`CREATE INDEX attempts_model_created ON attempts (model_id, created_at)`);

    // Prices are placeholder reference prices in USD per million tokens. Local models are free,
    // so these only make "estimated cost" meaningful. Set them from a real price list before quoting savings.
    await db.query(`
      INSERT INTO models
        (name, upstream_name, provider, tier, base_url, context_limit, supports_tools, max_slots, input_price, output_price)
      VALUES
        ('local-4b', 'qwen3.5:4b', 'ollama', 'small', 'http://127.0.0.1:11434', 8192, true, 1, 0.05, 0.20),
        ('local-9b', 'qwen3.5:9b', 'ollama', 'large', 'http://127.0.0.1:11434', 8192, true, 1, 0.10, 0.40),
        ('fake-a', 'fake-a', 'fake', 'small', 'http://127.0.0.1:4001', 8192, false, 50, 0.05, 0.20)`);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`DROP TABLE attempts, requests, models`);
  }
}
