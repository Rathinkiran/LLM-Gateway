import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AppsAndKeys1798800000000 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      CREATE TABLE apps (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        requests_per_min integer NOT NULL CHECK (requests_per_min > 0),
        tokens_per_min integer NOT NULL CHECK (tokens_per_min > 0),
        monthly_budget numeric(16, 9) NOT NULL CHECK (monthly_budget >= 0),
        cache_enabled boolean NOT NULL DEFAULT true
      )`);
    await db.query(`
      CREATE TABLE api_keys (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        app_id uuid NOT NULL REFERENCES apps (id) ON DELETE CASCADE,
        key_hash text NOT NULL UNIQUE,
        prefix text NOT NULL,
        expires_at timestamptz,
        revoked_at timestamptz
      )`);
    await db.query(`ALTER TABLE requests ADD CONSTRAINT requests_app_fk FOREIGN KEY (app_id) REFERENCES apps (id)`);
    await db.query(`ALTER TABLE requests ADD COLUMN error_type text`);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`ALTER TABLE requests DROP COLUMN error_type, DROP CONSTRAINT requests_app_fk`);
    await db.query(`DROP TABLE api_keys, apps`);
  }
}
