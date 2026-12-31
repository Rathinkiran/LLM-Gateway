import { createHash, randomBytes } from 'node:crypto';

/** Keys are 32 random bytes, so a plain fast hash is enough. Slow password hashing would add nothing. */
export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

export function newApiKey() {
  const key = `gw_live_${randomBytes(32).toString('base64url')}`;
  return { key, keyHash: hashKey(key), prefix: key.slice(0, 12) };
}

export function readBearer(header: string | undefined): string | undefined {
  return /^Bearer +(\S+)$/i.exec(header ?? '')?.[1];
}
