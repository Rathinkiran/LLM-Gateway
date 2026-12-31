import { Body, Controller, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ApiKeyGuard, type AppRequest } from '../auth/api-key.guard.js';
import type { ChatResponse } from '../providers/provider.js';
import { ChatService } from './chat.service.js';

@Controller('v1/chat/completions')
@UseGuards(ApiKeyGuard)
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Post()
  @HttpCode(200)
  async create(
    @Body() body: unknown,
    @Req() req: AppRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ChatResponse> {
    const response = await this.chat.complete(req.gatewayApp, req.id, body);
    reply.header('x-gateway-model', response.model);
    return response;
  }
}
