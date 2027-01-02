# LLM gateway

[![Checks](https://github.com/Rathinkiran/LLM-Gateway/actions/workflows/checks.yml/badge.svg)](https://github.com/Rathinkiran/LLM-Gateway/actions/workflows/checks.yml)

One API between apps and AI models. It uses the OpenAI request format, so an app can switch to it by changing its base URL and API key.

**Status: built and measured.** Apps have their own API keys, rate limits and monthly budget, shared by every gateway. Each request goes to a small or large model depending on how hard it is, and moves to another model if that one fails. Repeated requests are answered from a private cache, an app can choose to reuse answers to similar questions, and JSON answers are checked. The gateway keeps answering when either Redis or PostgreSQL is down. The results are below.

**Contents:** [Demo](#demo) · [How it works](#how-it-works) · [Results](#results) · [Run it](#run-it) · [Choosing a model](#choosing-a-model) · [Cache](#cache) · [JSON answers](#json-answers) · [Limits](#limits) · [When a model fails](#when-a-model-fails) · [Outages](#when-redis-or-postgresql-is-down) · [Charts](#charts) · [Test](#test) · [What is next](#what-is-next)

## Demo

[![A model is switched off under load, the other one takes over, and the first one recovers](docs/demo.gif)](https://cdn.jsdelivr.net/gh/Rathinkiran/LLM-Gateway@8db1613/docs/demo.mp4)

4 times normal speed. [Watch the full video](https://cdn.jsdelivr.net/gh/Rathinkiran/LLM-Gateway@8db1613/docs/demo.mp4) (100 seconds, no sound). One model is off for 25 seconds, and all 3,750 requests still succeed. Then two real local models answer an easy and a hard question.

## How it works

```mermaid
flowchart TD
    app["App<br/>OpenAI format + API key"] --> key["Check the key"]
    key --> route["Choose the models, in order"]
    route --> cache{"Saved answer?"}
    cache -- yes --> reply["Reply"]
    cache -- no --> server["Pick a healthy server"]
    subgraph each["For each model, until one gives a valid answer"]
        server --> reserve["Reserve limits and budget"]
        reserve --> slot["Take a slot"]
        slot --> ask["Ask the model"]
        ask --> valid{"Worked, and valid<br/>if JSON was asked for?"}
        valid -- "no: retry, repair or next model" --> server
    end
    valid -- yes --> reply
    reply --> log["Save the log in the background"]
```

| Part | Used for |
| --- | --- |
| NestJS, Fastify, TypeScript | The gateway |
| Redis with Lua scripts | Limits, budgets, slots, circuit breakers and cache, shared by every gateway |
| PostgreSQL | Apps, keys, models and logs |
| BullMQ | Saving logs without making the app wait |
| Ollama, and a fake provider | Local models, and models that fail on demand for tests |
| Prometheus and Grafana | Metrics and charts |

The gateways keep no important state themselves, so several can run side by side. [HANDOFF.md](HANDOFF.md) explains each part, the decisions and the problems found on the way.

## Results

Measured on 2 January 2027 on one Apple M4 Mac with 16 GB of memory. Each result file says if it was on battery or plugged in. The gateway, PostgreSQL, Redis, the fake models and the traffic sender all shared that Mac. The models are fake ones that answer after a fixed delay, so these numbers show the gateway and not the speed of an AI model.

| Test | Result |
| --- | --- |
| Added delay at 400 requests a second | 2.6 ms (P50) and 3.2 ms (P95), against calling the model directly |
| First model down for 22 seconds, at 400 requests a second | All 8,799 requests succeeded, through the second model. P95 rose from 106 ms to 426 ms |
| The same outage without a second model | 0% succeeded during the outage |
| Highest rate tried on one gateway, 800 a second | 100% succeeded. P95 rose from about 106 ms to 114 ms |
| 5 times more traffic than the model can take | 47.6 of a possible 50 answers a second. The rest were refused in 3.2 ms (P95) |
| 300 requests at once with a limit of 100, on 3 gateways | Exactly 100 allowed, in 5 of 5 runs |
| 90 requests at once with a small budget, on 3 gateways | No overspending, in 5 of 5 runs |
| 500 identical requests at once, on 3 gateways | 1 model call, in 5 of 5 runs |
| 20% of model answers are broken JSON | 99.8% valid answers, against 80.4% without the gateway. No broken answer was returned |

400 a second is the rate these tests used, not the highest possible. The full results are in [results/](results/). Repeat any of them with `pnpm load <name>`:

```bash
pnpm build
pnpm load ramp    # or generator, overload, races, broken-json
LOAD_RPS=400 pnpm load overhead    # or outage-with-fallback, outage-without-fallback
```

### Is the routing any good?

**Yes, for plain questions with thinking off.** There the small model starts the answer, and the gateway looks at how sure it is of its first word. If it is not sure enough, it is stopped and the large model answers.

I tested this with two local models (`qwen3.5:4b` and `qwen3.5:9b`) on 600 public questions with known answers: maths, code, science, general knowledge, news labels and text extraction. The cut-off was chosen on 400 other questions and fixed before these were scored, once.

| On 600 new questions | Right | Sent to the large model |
| --- | --- | --- |
| Always small | 80.2% | 0% |
| Keyword rules | 80.5% | 18% |
| **First-word check (used)** | **84.0%** | **39%** |
| Always large | 85.0% | 100% |

- It beat the keyword rules by 3.5 points (95% range 1.3 to 5.7), and a random choice with the same share of large calls by 1.9 points (0.5 to 3.4). Both had to be clearly above zero to pass.
- It was 1 point below always using the large model (-2.7 to 0.7), with 61% fewer calls to it.
- The keyword rules were no better than random (-0.6 points, -1.8 to 0.7). They are still used where the check was not tested: JSON, tools, images and thinking.

**It does not save time on this Mac.** I sent 30 of these questions through the running gateway. It made the same choice as the test every time, and sent 10 to the large model. But 16 GB does not hold both models, so a switch reloads one:

| Mean time per question | Always small | Always large | First-word check |
| --- | --- | --- | --- |
| Ollama keeps 1 model loaded | 2.0 s | 3.6 s | 5.7 s |
| Ollama may keep 2 loaded | 2.6 s | 4.2 s | 5.8 s |

The gain is fewer calls to the large model, which matters when that model is paid or busy. Time with both models loaded has not been measured.

**What did not work:** on an earlier set of 600 questions (400 to learn from, 200 hidden), a router that looks up the 40 most similar known questions by embedding got 82% right, but sent 80% to the large model. That was not clearly better than random (1.3 points, -0.2 to 2.9), so it is not in the gateway.

These results are for these two models and short questions. Another small model needs its own cut-off. On the earlier set I corrected the marking of code answers without quotes, for both models, before scoring its hidden questions. The code is in [apps/gateway/router-eval/](apps/gateway/router-eval/). The questions are not in the repository because they belong to their datasets: GSM8K, CRUXEval, ARC, MMLU, AG News and SQuAD.

## Run it

You only need Docker. This starts everything: PostgreSQL, Redis, two fake models, the gateway on http://127.0.0.1:3000 and a page to try it on http://127.0.0.1:3002:

```bash
docker compose up --build --detach --wait playground
```

**Open http://127.0.0.1:3002**, ask a question, and see which model answers and why. You can also switch a fake model off and watch the other one take over.

![The playground: the small model is not sure enough, so the question moves to the large one](docs/playground.png)

For real answers, [start Ollama](#models) and choose "Real models". The page keeps the app key on its server, and only this computer can open it.

The admin key is `local-demo-admin-key`, unless `ADMIN_API_KEY` is set. Only this computer can reach the ports. `docker compose down` stops it and keeps the data.

With Node.js 24.11 or later, the same from a terminal:

```bash
node --env-file-if-exists=.env demo/ask.ts       # asks, switches the first model off, asks again
node --env-file-if-exists=.env demo/outage.ts    # 75 seconds of traffic with an outage in the middle
```

### For development

This runs the gateway outside Docker, with its own separate data. It uses the same ports, so stop the one above first. You need Node.js 24.11 or later, pnpm, and Docker.

```bash
cp .env.example .env    # then set ADMIN_API_KEY, for example with: openssl rand -hex 32
pnpm install
pnpm build
pnpm infra:up       # PostgreSQL and Redis
pnpm db:migrate     # creates the tables and adds four models
```

Then start each of these in its own terminal:

```bash
pnpm start:fake     # two fake models, on ports 4001 and 4002
pnpm start:gateway  # http://127.0.0.1:3000
```

Create an app and a key. The key is shown only once:

```bash
source .env

# For the one-command start without a .env: ADMIN_API_KEY=local-demo-admin-key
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

Add `"stream":true` to receive the answer piece by piece (use `curl -N`).

`GET /v1/models` lists the models an app can name.

See what was saved:

```bash
docker compose -f infra/docker-compose.yml exec postgres \
  psql -U gateway -c "SELECT r.status, a.error_type, r.estimated_cost, r.latency_ms FROM requests r JOIN attempts a ON a.request_id = r.id"
```

## Choosing a model

`auto` picks from `DEFAULT_MODEL` and `FALLBACK_MODELS`, in one of two ways. The reason is saved in `requests.route_reason` and sent back in the header `x-gateway-reason`.

**First-word check.** The small model starts to answer. If it is less sure of its first word than `models.min_first_logprob` (80.6% for `local-4b`), it is stopped and the large model answers, for example `first word 60.7% sure, so large model`. The app never sees the stopped answer, and is charged only the safe upper limit for its prompt, plus one word. If the large model fails, the small one answers after all.

It is used for plain text with `"reasoning_effort": "none"`, when the small model has a cut-off and a large model is available. To turn it off, set `min_first_logprob` to `NULL`.

**Keyword rules.** Everything else gets a score, such as `score=4: code, reasoning`. Models of the right size are tried first, then the others.

| Signal | Points |
| --- | --- |
| Prompt over about 1,500 tokens | +2 |
| Contains code or a stack trace | +2 |
| Asks to compare, plan, prove or debug | +2 |
| Needs JSON with nested fields | +1 |
| Short request to classify or extract | -2 |

A score of 2 or more goes to a `large` model first. See [Is the routing any good?](#is-the-routing-any-good)

**Several servers:** `models.base_urls` can list more than one server for a model. The gateway takes two healthy ones at random and uses the less busy one. Each server has its own slots and circuit breaker.

## Cache

An identical request from the same app gets the saved answer for one hour, at no cost. It still counts towards the request limit. If identical requests arrive together, one asks the model and the others wait for its answer.

- Used when `temperature` is 0, or with the header `x-gateway-cache: true`.
- Not used with `Cache-Control: no-store`, or if the app was created with `"cache_enabled": false`.
- `x-gateway-cache` in the reply is `hit`, `similar`, `miss` or `skip`.
- Errors, invalid JSON and unfinished streams are never saved.

### Similar questions

With the header `x-gateway-cache: similar`, an app also accepts the saved answer to a question that asks the same in other words. **It is off unless an app asks for it, because it can be wrong.**

1. An embedding model finds the most similar earlier question of the same app, with the same model, system prompt and settings.
2. If it is at least 0.9 alike, the small model is asked for one word: does one answer fit both questions? Similarity alone is not enough, because "from Paris to Rome" and "from Rome to Paris" look almost the same.
3. After a Yes, the saved answer is used, and the reply says `x-gateway-cache: similar`. The app pays only for the check.

| 1,000 question pairs not used to choose the rules | Reused | Labelled as different questions |
| --- | --- | --- |
| Similarity of 0.9 alone | 475 | 170 (36%) |
| Similarity of 0.96 alone | 164 | 38 (23%) |
| **With the small model's check** | 95 | 12 (12.6%) |

**This missed the goal of at most 10%, which was set before the test.** People labelled the pairs, and some labels can be argued about. Use it for FAQ-style questions, not where a wrong answer does harm. The check is also careful: it found 83 of the 368 pairs labelled as the same. These are labelled pairs from Quora, not real traffic. Result: [similar-questions-hidden.json](results/similar-questions-hidden.json).

- Only for one plain-text question of up to 300 characters, without tools or JSON.
- The last 100 questions per group are kept for at most one hour.
- If the embedding model or the check is slow or down, the question is answered as usual.

It needs an embedding model. Run it in a second Ollama, so that it does not push the chat model out of memory. Then set `EMBEDDING_URL=http://127.0.0.1:11435` in `.env`. The one-command start has this already, for the playground's real models.

```bash
ollama pull nomic-embed-text
OLLAMA_HOST=127.0.0.1:11435 ollama serve
```

## JSON answers

If a request has a `response_format`, the answer is checked against its JSON Schema (draft-07 or 2020-12). An invalid answer goes back to the model once, with the reason. If that fails too, the next model is used. An invalid answer is never returned. A JSON stream is checked in full before any of it is sent.

`local-4b` can use up `max_tokens` by thinking before it writes any JSON. Send `"reasoning_effort": "none"`, or raise `max_tokens`.

## Limits

Before each call, the gateway reserves the most the request could use: its size in bytes as input tokens, plus `max_tokens` of output. Afterwards it refunds what was not used. One Redis script checks the request rate, token rate and budget together, so parallel requests cannot take the same allowance twice.

| Code | Status | Meaning |
| --- | --- | --- |
| `model_invalid_format` | 502 | The model did not return the requested JSON |
| `invalid_api_key` | 401 | Missing, unknown, expired or revoked key |
| `request_too_large` | 400 | Could use more tokens than the app gets per minute |
| `requests_per_min_exceeded`, `tokens_per_min_exceeded` | 429 | Retry after `Retry-After` seconds |
| `budget_exceeded` | 429 | Could go over this month's budget (UTC months) |
| `queue_full`, `queue_timeout` | 503 | The model is busy |
| `model_unavailable` | 503 | The model keeps failing and is paused |
| `all_models_failed` | 503 | No model for `auto` could answer |
| `deadline_exceeded` | 504 | The whole request took too long |
| `limits_unavailable`, `settings_unavailable` | 503 | Limits or keys cannot be checked, because of an outage |

Every model call has its own reservation, so a fallback cannot push an app over its budget. If a call times out, is cancelled, breaks off halfway or reports no token usage, its real cost is unknown, so its full reservation is charged. Other failed calls are not charged.

## When a model fails

`auto` tries its models in the order from [Choosing a model](#choosing-a-model). A model that lacks tool support or context length for the request is skipped. If an app names a model, it gets that model or an error, never a different one.

| Failure | What happens |
| --- | --- |
| 500, 502, 503 or lost connection | One retry after a random short delay, then the next model |
| 429 | One retry if `Retry-After` is 2 seconds or less, otherwise the next model |
| Timeout, or a full queue | The next model |
| 400 | The error goes back to the app |
| 401, 403 or 404 from the model | The model is paused, and the next model is used |

- **Deadline:** queueing, retries and fallback all share one deadline, `REQUEST_DEADLINE_MS`.
- **Circuit breaker:** if at least 10 calls were made in 30 seconds and half failed, the model is paused for 20 seconds. Then one test call decides if it is used again. The state is in Redis, so all gateways share it. `GET /admin/models` shows it. The pause applies to one server, so other servers of the same model stay in use.
- **Headers:** `x-gateway-model` names the model that answered. `x-gateway-fallback` is `true` if it was not the first choice. `x-gateway-reason` says why that model was used.
- **Streaming:** another model can take over only before the first token. After that, a failure ends the stream with an error and no `[DONE]`.
- **Disconnects:** if the app leaves, the model call is cancelled and its slot is freed.

## When Redis or PostgreSQL is down

| Down | What the gateway does |
| --- | --- |
| Redis | Each gateway allows 10% of an app's limits, and one fixed 10% share of its remaining budget for the whole outage (`OUTAGE_SHARE`). The spending is added back to Redis afterwards |
| PostgreSQL | Keys used in the last 60 seconds keep working. Logs wait in a Redis queue and are saved later |
| Both | Refuses requests with 503, because budgets cannot be checked |

`/health/ready` fails only when both are down. A gateway needs both to start.

## Charts

![Dashboard during an outage test: fake-b takes over while fake-a is off, and the error rate stays at zero](docs/dashboard-outage.png)

The dashboard during `demo/outage.ts`. Only `fake-a` is given a 100 ms delay there, so `fake-b` looks faster once `fake-a` is paused. The latency chart is rounded up to wide steps. The measured times are in [Results](#results).

```bash
pnpm monitoring:up    # Prometheus and Grafana, both only on this computer
```

Both ways of running the gateway work with it. Open http://127.0.0.1:3001 for the dashboard: traffic, P95 latency, errors, fallbacks, cache hits, tokens, cost per hour and average cost per request. Cache hits have their own `cache` line, so they do not make a model look faster. Metrics are served on `METRICS_PORT`, apart from the API, so exposing the API does not expose them. `pnpm monitoring:down` stops both.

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
| `fake-a`, `fake-b` | Fake provider | None |
| `local-4b` | Ollama, `qwen3.5:4b` | `ollama pull qwen3.5:4b` (3.3 GB) |
| `local-9b` | Ollama, `qwen3.5:9b` | `ollama pull qwen3.5:9b` (6.6 GB) |

`auto` uses the fake models by default. The playground has both. For the local ones in development, set `DEFAULT_MODEL=local-4b` and `FALLBACK_MODELS=local-9b` in `.env`.

Run Ollama directly on macOS, not in Docker, so it can use the GPU:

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

These control `fake-a`. Use port 4002 for `fake-b`. To see fallback, send `{"down":true}` to `fake-a`, then send an `auto` request.

| Setting | Effect | Gateway returns if no other model can answer |
| --- | --- | --- |
| `rate429`, `retryAfterSeconds` | Rate limited | 429 with `Retry-After` |
| `rate500` | Server error | 502 |
| `rateTimeout` | Never answers | 504 |
| `down` | Drops connections | 502 |
| `rateBrokenJson` | Normal reply with invalid JSON inside | 502 if the request asked for JSON, otherwise 200 |
| `brokenJsonNext` | The next N replies contain invalid JSON | 200 after a repair, if N is 1 |
| `delayMs` | Slow reply | 200 |
| `completionTokens` | Longer reply, still capped by `max_tokens` | 200 |
| `omitUsage` | Reply without token counts | 200 |
| `failNext` | The next N calls return 500 | 200 after a retry, if N is 1 |
| `chunkDelayMs` | Pause between streamed words | 200 |
| `dropAfterChunks` | Drops the stream after N words | 200, then an error in the stream |
| `oneTokenReply` | What it says when `max_tokens` is 1, such as `Yes` | 200 |
| `firstLogprob` | How sure the model is of its first word, from 0 (certain) down. `null` leaves it out | 200 |

`GET /control` shows the current settings and how many calls arrived, and the most handled at once.

## Test

`pnpm test` needs PostgreSQL and Redis running. It uses a temporary PostgreSQL database and Redis databases 12 to 15, and removes its data afterwards.

`multi-gateway.spec.ts` starts three gateway processes and sends parallel requests to all of them. It checks that they cannot exceed a rate limit, a budget or a model's slots, and that a crashed gateway's slot is freed. It also checks that they share one circuit breaker and send a single test call.

`reliability.spec.ts` covers retries, fallback, streaming, cancellation and outages.

`answers.spec.ts` covers the cache, similar questions, both ways of choosing a model, JSON checks, load balancing and metrics.

On every push, GitHub builds the project, checks the types, runs these tests, and tries the one-command start ([checks.yml](.github/workflows/checks.yml)).

There are 167 tests: 155 for the gateway and 12 for the fake provider. The load tests are separate (`pnpm load`), and so are the routing experiments in [apps/gateway/router-eval/](apps/gateway/router-eval/).

## Notes

- Prompt text is not stored, only its SHA-256 hash and token count. The one exception is `x-gateway-cache: similar`, which keeps the question's text in Redis, and on its disk, for up to one hour. Cached answers are stored in Redis, and on its disk, for one hour.
- Model prices are placeholders. Set real reference prices in the `models` table before quoting any savings.
- Requests from a known app are saved even if they are refused, except a body that is not JSON at all or is over 1 MB. Requests with a wrong key are only counted, so strangers cannot fill the database.
- JSON Schemas come from apps, and a slow `pattern` in one could hold up the gateway. Give keys only to apps you trust.
- Spending during a Redis outage is lost from the budget if that gateway crashes before Redis is back. It stays in PostgreSQL.
- Calls that were running when Redis failed are not in PostgreSQL yet, so they can take an app slightly over its budget during the outage.
- Logs that wait in memory because both databases are down are lost if the gateway stops.
- If a gateway crashes during a call, that request's reservation stays charged. This can waste a little budget but never overspends it.

## What is next

- A cloud model, for real costs and a fallback from local to cloud.
- A trace for each request, and alerts for errors and budgets.
- The playground online.
- Test the first-word check with models that are further apart, and for JSON, tools and thinking.
