import 'reflect-metadata';
import { loadConfig } from './config.js';
import { createApp } from './create-app.js';

const config = loadConfig();
const app = await createApp(config);
// Local only: there are no API keys until week 2.
await app.listen(config.port, '127.0.0.1');
