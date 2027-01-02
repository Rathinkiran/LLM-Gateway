import 'reflect-metadata';
import { loadConfig } from './config.js';
import { createApp } from './create-app.js';

const config = loadConfig();
const app = await createApp(config);
// Local only by default: put a proxy with HTTPS in front before exposing this.
await app.listen(config.port, config.listenHost);
