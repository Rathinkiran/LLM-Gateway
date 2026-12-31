import type { MigrationInterface, QueryRunner } from 'typeorm';

/** A second model to fall back to. Its price is a placeholder too, and higher on purpose. */
export class SecondFakeModel1798900000000 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`
      INSERT INTO models
        (name, upstream_name, provider, tier, base_url, context_limit, supports_tools, max_slots, input_price, output_price)
      VALUES
        ('fake-b', 'fake-b', 'fake', 'large', 'http://127.0.0.1:4002', 8192, true, 50, 0.10, 0.40)`);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`DELETE FROM models WHERE name = 'fake-b'`);
  }
}
