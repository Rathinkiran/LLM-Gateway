/**
 * Checks the request rate, token rate and budget, then takes from all three. If any check fails, nothing is taken.
 * Uses the Redis clock, because gateways' clocks can differ.
 *
 * KEYS: request bucket, token bucket, budget, reservation
 * ARGV: requests per minute, tokens per minute, budget, tokens to reserve, cost to reserve,
 *       requests to take (1, or 0 for a later model call of the same request)
 * Returns: { 'ok' | 'requests' | 'tokens' | 'budget', milliseconds until a retry can work }
 */
export const RESERVE = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local rpm, tpm, budget = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local tokens, cost, requests = tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])

local function level(key, limit)
  local saved = redis.call('HMGET', key, 'level', 'at')
  if not saved[1] then return limit end
  return math.min(limit, tonumber(saved[1]) + math.max(0, now - tonumber(saved[2])) * limit / 60000)
end

local requestLevel = level(KEYS[1], rpm)
if requestLevel < requests then return { 'requests', math.ceil((1 - requestLevel) * 60000 / rpm) } end

local tokenLevel = level(KEYS[2], tpm)
if tokenLevel < tokens then return { 'tokens', math.ceil((tokens - tokenLevel) * 60000 / tpm) } end

local spent = tonumber(redis.call('GET', KEYS[3]) or '0')
if spent + cost > budget then return { 'budget', 0 } end

redis.call('HSET', KEYS[1], 'level', string.format('%.6f', requestLevel - requests), 'at', string.format('%.0f', now))
redis.call('HSET', KEYS[2], 'level', string.format('%.6f', tokenLevel - tokens), 'at', string.format('%.0f', now))
redis.call('PEXPIRE', KEYS[1], 120000)
redis.call('PEXPIRE', KEYS[2], 120000)
redis.call('INCRBY', KEYS[3], string.format('%.0f', cost))
redis.call('EXPIRE', KEYS[3], 3456000)
redis.call('HSET', KEYS[4], 'tokens', ARGV[4], 'cost', ARGV[5])
redis.call('EXPIRE', KEYS[4], 86400)
return { 'ok', 0 }
`;

/**
 * Replaces a reservation with what was really used. Deleting the reservation makes a second call do nothing.
 *
 * KEYS: token bucket, budget, reservation
 * ARGV: tokens used, real cost
 */
export const SETTLE = `
local reserved = redis.call('HMGET', KEYS[3], 'tokens', 'cost')
if not reserved[1] then return 0 end
redis.call('DEL', KEYS[3])
redis.call('INCRBY', KEYS[2], string.format('%.0f', tonumber(ARGV[2]) - tonumber(reserved[2])))
-- A missing bucket means it has been idle long enough to be full again.
if redis.call('EXISTS', KEYS[1]) == 1 then
  redis.call('HINCRBYFLOAT', KEYS[1], 'level', tonumber(reserved[1]) - tonumber(ARGV[1]))
end
return 1
`;

/** Adds spending that Redis missed while it was down. KEYS: budget. ARGV: cost */
export const ADD_SPENT = `
redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('EXPIRE', KEYS[1], 3456000)
return 1
`;
