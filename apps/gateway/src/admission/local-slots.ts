/** Slots of one gateway, for when Redis is down. Behaves like the ACQUIRE script. */
export class LocalSlots {
  private readonly servers = new Map<string, { active: Set<string>; queue: string[] }>();

  acquire(serverId: string, callId: string, slots: number, queueLimit: number): 'acquired' | 'waiting' | 'full' {
    let server = this.servers.get(serverId);
    if (!server) this.servers.set(serverId, (server = { active: new Set(), queue: [] }));
    const { active, queue } = server;
    const place = queue.indexOf(callId);
    const ahead = place === -1 ? queue.length : place;
    if (ahead < slots - active.size) {
      if (place !== -1) queue.splice(place, 1);
      active.add(callId);
      return 'acquired';
    }
    if (place === -1) {
      if (ahead >= queueLimit) return 'full';
      queue.push(callId);
    }
    return 'waiting';
  }

  load(serverId: string): { active: number; waiting: number } {
    const server = this.servers.get(serverId);
    return { active: server?.active.size ?? 0, waiting: server?.queue.length ?? 0 };
  }

  release(serverId: string, callId: string): void {
    const server = this.servers.get(serverId);
    if (!server) return;
    server.active.delete(callId);
    const place = server.queue.indexOf(callId);
    if (place !== -1) server.queue.splice(place, 1);
  }
}
