import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { loadConfig } from '../config.js';
import { databaseOptions } from './options.js';

const db = await new DataSource(databaseOptions(loadConfig().databaseUrl)).initialize();
try {
  const applied = await db.runMigrations();
  console.log(applied.length ? `Applied: ${applied.map((m) => m.name).join(', ')}` : 'Database is up to date');
} finally {
  await db.destroy();
}
