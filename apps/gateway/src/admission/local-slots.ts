/** Slots of one gateway, for when Redis is down. Behaves like the ACQUIRE script. */
export class LocalSlots {
  private readonly models = new Map<string, { active: Set<string>; queue: string[] }>();

  acquire(modelId: string, callId: string, slots: number, queueLimit: number): 'acquired' | 'waiting' | 'full' {
    let model = this.models.get(modelId);
    if (!model) this.models.set(modelId, (model = { active: new Set(), queue: [] }));
    const { active, queue } = model;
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

  release(modelId: string, callId: string): void {
    const model = this.models.get(modelId);
    if (!model) return;
    model.active.delete(callId);
    const place = model.queue.indexOf(callId);
    if (place !== -1) model.queue.splice(place, 1);
  }
}
