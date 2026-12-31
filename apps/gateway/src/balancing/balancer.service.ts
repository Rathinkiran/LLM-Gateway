import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { ModelEntity } from '../db/entities.js';
import { BreakerService } from '../reliability/breaker.service.js';
import { AdmissionService } from '../admission/admission.service.js';

/** One place a model runs. Each server has its own slots, queue and circuit breaker. */
export interface ModelServer {
  id: string;
  /** Name of the model. */
  name: string;
  url: string;
  maxSlots: number;
}

export function serversOf(model: ModelEntity): ModelServer[] {
  return model.baseUrls.map((url) => ({
    id: `${model.id}:${createHash('sha256').update(url).digest('hex').slice(0, 8)}`,
    name: model.name,
    url,
    maxSlots: model.maxSlots,
  }));
}

@Injectable()
export class BalancerService {
  constructor(
    private readonly breaker: BreakerService,
    private readonly admission: AdmissionService,
  ) {}

  /**
   * Takes two healthy servers at random and returns the less busy one. Looking at only two avoids every
   * gateway rushing to the same "best" server. A retry avoids the server that just failed, if it can.
   * Throws 503 if no server is healthy.
   */
  async pick(model: ModelEntity, avoid?: string): Promise<ModelServer> {
    const servers = serversOf(model);
    if (servers.length === 1) {
      await this.breaker.check(servers[0]);
      return servers[0];
    }

    const checks = await Promise.allSettled(servers.map((server) => this.breaker.check(server)));
    const healthy = servers.filter((_, i) => checks[i].status === 'fulfilled');
    if (healthy.length === 0) throw (checks[0] as PromiseRejectedResult).reason;
    const others = healthy.filter((server) => server.id !== avoid);
    const pool = others.length > 0 ? others : healthy;

    const first = takeRandom(pool);
    if (pool.length === 0) return first;
    const second = takeRandom(pool);
    const [busyFirst, busySecond] = await Promise.all([this.admission.load(first), this.admission.load(second)]);
    return busySecond.active + busySecond.waiting < busyFirst.active + busyFirst.waiting ? second : first;
  }
}

const takeRandom = <T>(items: T[]): T => items.splice(Math.floor(Math.random() * items.length), 1)[0];
