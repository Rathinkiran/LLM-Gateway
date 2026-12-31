# LLM gateway

One API between apps and AI models. It uses the OpenAI request format, so an app can switch to it by changing its base URL.

**Status: week 1 of 6.** One request can go to a fake provider or to Ollama, and is saved in PostgreSQL. There are no API keys, limits, retries, fallback, cache, router or streaming yet, so the gateway only listens on `127.0.0.1`.

## Run it

You need Node.js 24.11 or later, pnpm, and Docker Desktop.

```bash
cp .env.example .env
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

Send a request:

```bash
curl -i http://127.0.0.1:3000/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Classify: my order is late"}]}'
```

See what was saved:

```bash
docker compose -f infra/docker-compose.yml exec postgres \
  psql -U gateway -c "SELECT r.status, a.error_type, r.estimated_cost, r.latency_ms FROM requests r JOIN attempts a ON a.request_id = r.id"
```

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

`GET /control` shows the current settings and how many calls arrived.

## Test

`pnpm test` needs PostgreSQL running. It creates a separate temporary database and deletes it afterwards.

## Notes

- Prompt text is never stored, only its SHA-256 hash and token count.
- Model prices are placeholders. Set real reference prices in the `models` table before quoting any savings.
- Requests rejected before a model is chosen, such as invalid JSON, are not saved.
