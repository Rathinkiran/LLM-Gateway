import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ChatResponse } from '../providers/provider.js';
import { ChatService } from './chat.service.js';
import { parseChatRequest } from './parse-chat-request.js';

@Controller('v1/chat/completions')
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Post()
  @HttpCode(200)
  async create(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ChatResponse> {
    const response = await this.chat.complete(req.id, parseChatRequest(body));
    reply.header('x-gateway-model', response.model);
    return response;
  }
}
