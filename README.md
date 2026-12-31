# LLM gateway

One API between apps and AI models. It uses the OpenAI request format, so an app can switch to it by changing its base URL.

**Status: week 2 of 6.** Apps have their own API keys, rate limits and monthly budget. Each model handles a fixed number of requests at once, with a short queue. These limits hold when several gateways run together. Retries, fallback, streaming, the cache and the router are not built yet.

## Run it

You need Node.js 24.11 or later, pnpm, and Docker Desktop.

```bash
cp .env.example .env    # then set ADMIN_API_KEY, for example with: openssl rand -hex 32
pnpm install
pnpm build
pnpm infra:up       # PostgreSQL and Redis
pnpm db:migrate     # creates the tables and adds three models
```

Then start each of these in its own terminal:

```bash
pnpm start:fake     # http://127.0.0.1:4001
pnpm start:gateway  # http://127.0.0.1:3000
```

Create an app and a key. The key is shown only once:

```bash
source .env

curl http://127.0.0.1:3000/admin/apps \
  -H "authorization: Bearer $ADMIN_API_KEY" -H 'content-type: application/json' \
  -d '{"name":"demo","requests_per_min":60,"tokens_per_min":100000,"monthly_budget":1}'

curl http://127.0.0.1:3000/admin/apps/APP_ID/keys \
  -H "authorization: Bearer $ADMIN_API_KEY" -H 'content-type: application/json' -d '{}'
```

Send a request:

```bash
curl -i http://127.0.0.1:3000/v1/chat/completions \
  -H 'authorization: Bearer YOUR_KEY' \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Classify: my order is late"}]}'
```

See what was saved:

```bash
docker compose -f infra/docker-compose.yml exec postgres \
  psql -U gateway -c "SELECT r.status, a.error_type, r.estimated_cost, r.latency_ms FROM requests r JOIN attempts a ON a.request_id = r.id"
```

## Limits

Before each call, the gateway reserves the most the request could use: its size in bytes as input tokens, plus `max_tokens` of output. Afterwards it refunds what was not used. One Redis script checks the request rate, token rate and budget together, so parallel requests cannot take the same allowance twice.

| Code | Status | Meaning |
| --- | --- | --- |
| `invalid_api_key` | 401 | Missing, unknown, expired or revoked key |
| `request_too_large` | 400 | Could use more tokens than the app gets per minute |
| `requests_per_min_exceeded`, `tokens_per_min_exceeded` | 429 | Retry after `Retry-After` seconds |
| `budget_exceeded` | 429 | Could go over this month's budget (UTC months) |
| `queue_full`, `queue_timeout` | 503 | The model is busy |
| `limits_unavailable` | 503 | Redis cannot be reached |

If a call times out or the model reports no token usage, its real cost is unknown, so the full reservation is charged. Other failed calls are not charged.

## Admin endpoints

All need `authorization: Bearer $ADMIN_API_KEY`.

| Endpoint | Purpose |
| --- | --- |
| `POST /admin/apps` | Create an app |
| `POST /admin/apps/:id/keys` | Create a key, with an optional `expires_at` |
| `DELETE /admin/apps/:id/keys/:keyId` | Revoke a key |
| `GET /admin/models` | List models with their IDs |
| `PATCH /admin/models/:id` | Turn a model on or off with `{"enabled": false}` |
| `GET /admin/usage?days=30` | Requests, tokens and estimated cost by day, app and model |

## Models

| Name | Runs on | Setup |
| --- | --- | --- |
| `fake-a` | Fake provider | None |
| `local-4b` | Ollama, `qwen3.5:4b` | `ollama pull qwen3.5:4b` (3.3 GB) |
| `local-9b` | Ollama, `qwen3.5:9b` | `ollama pull qwen3.5:9b` (6.6 GB) |

`auto` uses `DEFAULT_MODEL` from `.env` until the router exists. Run Ollama directly on macOS, not in Docker, so it can use the GPU:

```bash
OLLAMA_CONTEXT_LENGTH=8192 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 ollama serve
```

## Make the fake provider fail

```bash
# 20% of replies contain broken JSON, and every reply takes 300 ms
curl http://127.0.0.1:4001/control -H 'content-type: application/json' \
  -d '{"rateBrokenJson":0.2,"delayMs":300}'

# Back to healthy
curl -X POST http://127.0.0.1:4001/control/reset
```

| Setting | Effect | Gateway returns |
| --- | --- | --- |
| `rate429`, `retryAfterSeconds` | Rate limited | 429 with `Retry-After` |
| `rate500` | Server error | 502 |
| `rateTimeout` | Never answers | 504 |
| `down` | Drops connections | 502 |
| `rateBrokenJson` | Normal reply with invalid JSON inside | 200, until format checks exist |
| `delayMs` | Slow reply | 200 |
| `completionTokens` | Longer reply, still capped by `max_tokens` | 200 |
| `omitUsage` | Reply without token counts | 200 |

`GET /control` shows the current settings and how many calls arrived, and the most handled at once.

## Test

`pnpm test` needs PostgreSQL and Redis running. It uses a temporary PostgreSQL database and Redis databases 14 and 15, and removes its data afterwards.

`multi-gateway.spec.ts` starts three gateway processes and sends parallel requests to all of them. It checks that they cannot exceed a rate limit, a budget or a model's slots, and that a crashed gateway's slot is freed.

## Notes

- Prompt text is never stored, only its SHA-256 hash and token count.
- Model prices are placeholders. Set real reference prices in the `models` table before quoting any savings.
- Requests refused by a check before the queue (invalid input, bad key, rate limit or budget) are not saved.
- If a gateway crashes during a call, that request's reservation stays charged. This can waste a little budget but never overspends it.
