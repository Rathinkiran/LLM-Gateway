const NOW = `
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
`;

/**
 * Asks whether a model may be called. After an open breaker's pause, one caller gets the test call.
 *
 * KEYS: breaker
 * ARGV: call ID to take the test call with, or '' to only look; how long the test call may take in ms
 * Returns: { 'closed' | 'open' | 'half_open', milliseconds until a retry can work }
 */
export const CHECK = `${NOW}
local b = redis.call('HMGET', KEYS[1], 'until', 'tester', 'testUntil')
if not b[1] then return { 'closed', 0 } end
if now < tonumber(b[1]) then return { 'open', tonumber(b[1]) - now } end
if b[2] and now < tonumber(b[3]) then return { 'open', 1000 } end
if ARGV[1] ~= '' then
  redis.call('HSET', KEYS[1], 'tester', ARGV[1], 'testUntil', string.format('%.0f', now + ARGV[2]))
  redis.call('PEXPIRE', KEYS[1], 600000)
end
return { 'half_open', 0 }
`;

/**
 * Saves how a call went. "until" is set only while the breaker is open. Then only the test call counts,
 * so a late result from before the breaker opened changes nothing.
 *
 * KEYS: breaker
 * ARGV: call ID, 'success' | 'failure' | 'fatal' | 'unknown', window in seconds, calls needed, pause in ms
 * Returns: 'opened' | 'closed' if that just happened, otherwise ''
 */
export const REPORT = `${NOW}
local key, result = KEYS[1], ARGV[2]

local function open()
  redis.call('DEL', key)
  redis.call('HSET', key, 'until', string.format('%.0f', now + ARGV[5]))
  redis.call('PEXPIRE', key, 600000)
  return 'opened'
end

local b = redis.call('HMGET', key, 'until', 'tester')
if b[1] then
  if b[2] ~= ARGV[1] then return '' end
  if result == 'unknown' then
    redis.call('HDEL', key, 'tester', 'testUntil')
    return ''
  end
  if result == 'success' then
    redis.call('DEL', key)
    return 'closed'
  end
  return open()
end

if result == 'unknown' then return '' end
if result == 'fatal' then return open() end

-- One counter per second: "123:calls" and "123:failed".
local second = math.floor(now / 1000)
redis.call('HINCRBY', key, second .. ':calls', 1)
if result == 'failure' then redis.call('HINCRBY', key, second .. ':failed', 1) end
redis.call('PEXPIRE', key, 600000)

local calls, failed = 0, 0
local all = redis.call('HGETALL', key)
for i = 1, #all, 2 do
  local at, kind = string.match(all[i], '^(%d+):(%a+)$')
  if tonumber(at) <= second - tonumber(ARGV[3]) then
    redis.call('HDEL', key, all[i])
  elseif kind == 'calls' then
    calls = calls + tonumber(all[i + 1])
  else
    failed = failed + tonumber(all[i + 1])
  end
end
if calls >= tonumber(ARGV[4]) and failed * 2 >= calls then return open() end
return ''
`;
