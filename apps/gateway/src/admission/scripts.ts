/**
 * Takes a slot, joins the queue, or keeps a place in it. A waiting request calls this repeatedly.
 * Slots and places in the queue both expire, so a crashed gateway cannot hold either forever.
 *
 * KEYS: active slots, queue, queue leases, queue counter
 * ARGV: request ID, slots, queue limit, slot lifetime in ms, queue lease in ms
 * Returns: 'acquired' | 'waiting' | 'full'
 */
export const ACQUIRE = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local id, slots, queueLimit = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
local slotMs, leaseMs = tonumber(ARGV[4]), tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
for _, gone in ipairs(redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now)) do
  redis.call('ZREM', KEYS[2], gone)
  redis.call('ZREM', KEYS[3], gone)
end

local free = slots - redis.call('ZCARD', KEYS[1])
local place = redis.call('ZRANK', KEYS[2], id)
local ahead = place or redis.call('ZCARD', KEYS[2])

if ahead < free then
  redis.call('ZREM', KEYS[2], id)
  redis.call('ZREM', KEYS[3], id)
  redis.call('ZADD', KEYS[1], now + slotMs, id)
  -- Lifetimes differ, so the list must last as long as its longest slot.
  if redis.call('PTTL', KEYS[1]) < slotMs then redis.call('PEXPIRE', KEYS[1], slotMs) end
  return 'acquired'
end

if not place then
  if ahead >= queueLimit then return 'full' end
  redis.call('ZADD', KEYS[2], redis.call('INCR', KEYS[4]), id)
end
redis.call('ZADD', KEYS[3], now + leaseMs, id)
return 'waiting'
`;

/** KEYS: active slots, queue, queue leases. ARGV: request ID */
export const RELEASE = `
for _, key in ipairs(KEYS) do redis.call('ZREM', key, ARGV[1]) end
return 1
`;

/** KEYS: active slots, queue leases. Returns: slots in use, requests waiting. Expired ones are not counted. */
export const LOAD = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
return { redis.call('ZCOUNT', KEYS[1], now, '+inf'), redis.call('ZCOUNT', KEYS[2], now, '+inf') }
`;
