/**
 * Returns the saved answer, or makes this caller the one that asks the model. Both in one step, so nobody
 * can miss an answer that is saved between two commands and then ask the model again.
 *
 * KEYS: cache, flight. ARGV: owner, lease in ms
 * Returns: { 'hit', answer } | { 'lead' } | { 'wait' }
 */
export const LOOKUP = `
local saved = redis.call('GET', KEYS[1])
if saved then return { 'hit', saved } end
if redis.call('SET', KEYS[2], ARGV[1], 'NX', 'PX', ARGV[2]) then return { 'lead' } end
return { 'wait' }
`;

/** Saves the answer and lets the waiting requests go. KEYS: cache, flight. ARGV: owner, answer, seconds to keep */
export const STORE = `
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
if redis.call('GET', KEYS[2]) == ARGV[1] then redis.call('DEL', KEYS[2]) end
return 1
`;

/** KEYS: flight. ARGV: owner, lease in ms, or 0 to give it up */
export const EXTEND = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == '0' then return redis.call('DEL', KEYS[1]) end
return redis.call('PEXPIRE', KEYS[1], ARGV[2])
`;

/** KEYS: cache, flight. Returns: 'ready' when a waiting request should look again, otherwise 'wait' */
export const PEEK = `
if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 0 then return 'ready' end
return 'wait'
`;
