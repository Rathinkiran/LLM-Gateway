import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Lets one model run on several servers, and lets requests that never reached a model be saved. */
export class ServersAndAudit1799000000000 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`ALTER TABLE models ADD COLUMN base_urls text[]`);
    await db.query(`UPDATE models SET base_urls = ARRAY[base_url]`);
    await db.query(`
      ALTER TABLE models
        ALTER COLUMN base_urls SET NOT NULL,
        ADD CONSTRAINT models_has_server CHECK (cardinality(base_urls) > 0),
        DROP COLUMN base_url`);
    await db.query(`ALTER TABLE attempts ADD COLUMN server text`);
    await db.query(`ALTER TABLE requests ALTER COLUMN tier DROP NOT NULL`);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`UPDATE requests SET tier = '' WHERE tier IS NULL`);
    await db.query(`ALTER TABLE requests ALTER COLUMN tier SET NOT NULL`);
    await db.query(`ALTER TABLE attempts DROP COLUMN server`);
    await db.query(`ALTER TABLE models ADD COLUMN base_url text`);
    await db.query(`UPDATE models SET base_url = base_urls[1]`);
    await db.query(`ALTER TABLE models ALTER COLUMN base_url SET NOT NULL, DROP COLUMN base_urls`);
  }
}
