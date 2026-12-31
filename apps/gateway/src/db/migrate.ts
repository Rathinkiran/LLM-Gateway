import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { databaseOptions } from './options.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is not set. See .env.example.');

const db = await new DataSource(databaseOptions(url)).initialize();
try {
  const applied = await db.runMigrations();
  console.log(applied.length ? `Applied: ${applied.map((m) => m.name).join(', ')}` : 'Database is up to date');
} finally {
  await db.destroy();
}
