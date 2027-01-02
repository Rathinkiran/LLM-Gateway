import type { MigrationInterface, QueryRunner } from 'typeorm';

/** The cut-off was chosen on 400 questions, then tested on 600 others. See router-eval/. */
export class FirstWordCheck1799100000000 implements MigrationInterface {
  async up(db: QueryRunner): Promise<void> {
    await db.query(`ALTER TABLE models ADD COLUMN min_first_logprob double precision`);
    await db.query(`UPDATE models SET min_first_logprob = -0.21624408662319183 WHERE upstream_name = 'qwen3.5:4b'`);
  }

  async down(db: QueryRunner): Promise<void> {
    await db.query(`ALTER TABLE models DROP COLUMN min_first_logprob`);
  }
}
