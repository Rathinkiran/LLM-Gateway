import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomUUID } from 'node:crypto';
import { AppModule } from './app.module.js';
import type { Config } from './config.js';
import { OpenAiErrorFilter } from './openai-error.filter.js';

export async function createApp(config: Config): Promise<NestFastifyApplication> {
  // The request ID is also the primary key of the requests table, so it is always generated here.
  const adapter = new FastifyAdapter({ genReqId: () => randomUUID(), requestIdHeader: false });
  adapter.getInstance().addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  const app = await NestFactory.create<NestFastifyApplication>(AppModule.register(config), adapter, {
    logger: ['log', 'warn', 'error'],
  });
  app.useGlobalFilters(new OpenAiErrorFilter());
  app.enableShutdownHooks();
  return app;
}
