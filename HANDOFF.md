# Handoff: LLM gateway

Written 1 January 2027, updated 2 January 2027. This file is meant to be enough on its own: what the project is, how it works inside, what was done and how, what is left, and how to continue.

**Where it stands (updated 2 January 2027)**

- The gateway is built, tested and measured. It starts with one command, and the demo scripts, GitHub checks, diagram and dashboard picture are in place.
- The load tests have been run. Results are in `results/` and in the README.
- Routing by the small model's first word passed its test on 600 new questions, and is in the gateway. The embedding router failed its test and was not added. See [Results](#13-results-so-far).
- **Next step:** push, check that the first GitHub run passes, then finish the GitHub page. See [Step 4](#step-4-presentation).

**Contents**

1. [Goal](#1-goal)
2. [The idea in simple words](#2-the-idea-in-simple-words)
3. [Architecture](#3-architecture)
4. [One request, step by step](#4-one-request-step-by-step)
5. [How each part works](#5-how-each-part-works)
6. [Data: PostgreSQL and Redis](#6-data-postgresql-and-redis)
7. [API](#7-api)
8. [Settings](#8-settings)
9. [Code map](#9-code-map)
10. [What was done, week by week](#10-what-was-done-week-by-week)
11. [Problems found and fixed](#11-problems-found-and-fixed)
12. [Run it and test it](#12-run-it-and-test-it)
13. [Results so far](#13-results-so-far)
14. [What is left](#14-what-is-left)
15. [Known limits](#15-known-limits)
16. [Interview answers](#16-interview-answers)
17. [Rules for the next chat](#17-rules-for-the-next-chat)

---

## 1. Goal

A standalone resume project: one API between apps and several AI models. It should end with real numbers in this line:

> Built an LLM gateway in NestJS, Redis and PostgreSQL with smart routing, fallback and per-app budgets. Kept X% of requests successful during a full model outage at Y requests per second, with Z ms added P95 latency.

Measured: **X = 100%, Y = 400, Z = 3 ms** (3.2 ms). The models were fake ones, so say "simulated outage".

It runs on one 16 GB Mac with local and fake models, so it needs no paid API. The original 6-week plan is `LLM gateway architecture and build plan.pdf` in the Downloads folder. Everything important from it is repeated here.

## 2. The idea in simple words

Without a gateway, every app talks to AI models directly. Each app then has to handle failures, limits, cost and repeated questions by itself.

With the gateway, apps send every prompt to one place. The gateway:

1. checks who is asking,
2. checks their limits and budget,
3. returns a saved answer if the same question was just asked,
4. picks a suitable model,
5. retries or switches model if something fails,
6. checks the answer if JSON was asked for,
7. records tokens, cost and time.

It uses the OpenAI request format, so an existing app can switch by changing its base URL and key.

## 3. Architecture

```
  Apps (OpenAI format + API key)
              |
              v
  +------------------------ Gateway (NestJS + Fastify) ------------------------+
  |                                                                            |
  |  API key -> read request -> router -> cache -> for each model in order:    |
  |                                                                            |
  |     pick server -> reserve limits -> take slot -> check breaker -> call    |
  |                                                                            |
  |  -> check JSON -> reply -> save log in the background                      |
  +-------+--------------------+--------------------+---------------------+----+
          |                    |                    |                     |
          v                    v                    v                     v
       Redis              PostgreSQL            AI models        Metrics port 9464
   limits, budgets,      apps, keys,         Ollama: local-4b,            |
   slots, breaker,       models, request     local-9b                     v
   cache, log queue      and attempt logs    Fake: fake-a, fake-b    Prometheus -> Grafana
```

**Gateways keep no important state of their own.** Limits, budgets, slots, breakers and the cache are in Redis, so several gateways can run side by side and still agree.

### Tools and why

| Tool | Used for | Why |
| --- | --- | --- |
| NestJS 12 with Fastify, TypeScript 6, Node 24 | The gateway | Clear modules |
| PostgreSQL 17, TypeORM 1.1 | Apps, keys, models, logs | Permanent records |
| Redis 7, ioredis, Lua scripts | Shared limits, slots, breaker, cache | A Lua script runs as one step, so parallel requests cannot interfere |
| BullMQ | Saving logs in the background | Answers do not wait for the database |
| undici | Calling models | Timeouts, cancelling and streaming |
| Ajv | Checking JSON answers | Standard JSON Schema support |
| prom-client, Prometheus, Grafana | Metrics and charts | No custom UI needed |
| Ollama | Local models | Free, and has an OpenAI-style API |
| Fake provider (small Fastify app) | Testing | Fails on demand, and is fast enough for load tests |
| Vitest, pnpm workspace, Docker Compose | Tests, packages, databases | |

**Different from the original plan**

| Plan | Actual | Reason |
| --- | --- | --- |
| Jest and Testcontainers | Vitest, with temporary databases in the running PostgreSQL | Simpler and faster to start |
| k6 for load tests | A small TypeScript tool in `apps/gateway/load/` | No extra install. It can also switch models off during a run |
| `/metrics` on the API | A separate local port | Exposing the API can never expose the metrics |
| `models.base_url` | `models.base_urls` (a list) | Needed for load balancing |
| Single-flight lock of 60 seconds | 3 seconds, renewed while the model works | If a gateway crashes, others take over quickly |
| Breaker and slots per model | Per server | One bad server does not pause the healthy ones |
| Separate queues for large and small prompts | Not built | On the plan's own list of things to drop first |
| Shadow mode for routing rules | Not built | Same list |

## 4. One request, step by step

The main code is `chat/chat.service.ts`. Follow it in this order: `answer` -> `cachedOrNew` -> `tryModels` -> `callModel` -> `send`.

1. **Check the API key** (`auth/api-key.guard.ts`). The key is hashed and looked up. A wrong key gets 401 and is only counted, not saved, so strangers cannot fill the database.
2. **Read the request** (`chat/parse-chat-request.ts`). Checks `model`, `messages`, `stream` and `n`. Always sets `max_tokens`, because the budget check needs to know the most a reply can cost. Compiles the JSON Schema, if there is one.
3. **Start the deadline.** One 60-second limit covers everything: queueing, retries and fallback.
4. **Route** (`router/`). A named model gives a list of one. `auto` gives an ordered list, and sometimes asks for the first-word check.
5. **Look in the cache** (`cache/`), if this request may use it. A hit skips every step about models.
6. **For each model in the list:**
   1. **Pick a server** (`balancing/`), leaving out paused ones.
   2. **Reserve** the most this call could use from the request limit, token limit and budget (`limits/`).
   3. **Take a slot**, or wait in the queue (`admission/`).
   4. **Check the breaker again**, because the server may have failed while this request waited.
   5. **Call the model** with its own 40-second timeout (`providers/`).
      With the first-word check, the first model is stopped after one word if it is not sure. Then the large models go first.
   6. **Report** the result to the breaker, free the slot, and refund what was not used.
   7. **Check the JSON**, if JSON was asked for. A bad answer gets one repair request.
   8. On failure: retry once, move to the next model, or stop. See [Retries and fallback](#retries-and-fallback).
7. **Save the answer in the cache**, if allowed.
8. **Reply**, with headers that say which model answered.
9. **Save the log** in the background (`usage/`) and update the metrics.

## 5. How each part works

### API keys

- A key looks like `gw_live_...` and holds 32 random bytes. Only its SHA-256 hash is stored, and the key is shown once.
- A fast hash is enough because the key is long and random. Slow password hashing protects weak passwords, which these are not.
- Keys can expire or be revoked. A revoked key stops working at once.
- Admin endpoints use a separate key, `ADMIN_API_KEY`.

### Rate limits and budgets

- **Token bucket:** each app has one bucket for requests per minute and one for tokens per minute. Buckets refill evenly.
- **Reserve, then refund:** before each call the gateway takes the most it could cost: the request's size in bytes plus 256 as input tokens, and `max_tokens` as output. Afterwards it gives back what was not used. Text never has more tokens than bytes, so this is always a safe upper limit.
- **One Lua script** (`limits/scripts.ts`) checks all three limits and takes from all of them, or from none. Two parallel requests can never both take the last allowance.
- **Whole numbers:** money is counted in billionths of a dollar, so it never drifts from rounding.
- **Every model call has its own reservation**, so a fallback cannot push an app over its budget. Only the first call counts towards the request limit.
- **What failed calls cost:** nothing if the model clearly did no work (429, 5xx, lost connection, 400, auth, model not found). If the call timed out, was cancelled, broke off halfway, or reported no usage, the real cost is unknown, so the full reservation is charged.
- Budget months are in UTC.

### Cache

- **Key:** SHA-256 of the app ID and the whole request, with fields sorted. Another app's answer can never be returned, and field order does not matter.
- **Used when** `temperature` is 0, or the request has the header `x-gateway-cache: true`.
- **Not used when** the request has `Cache-Control: no-store`, the app has `cache_enabled: false`, or Redis is down.
- **Kept** for 1 hour, and only if the answer is at most 1 MB. Errors, invalid JSON and broken streams are never saved.
- A hit costs nothing, but still counts towards the request limit.
- **Single-flight:** when identical requests arrive together, the first one asks the model and the others wait. Its lock lasts 3 seconds and is renewed every second. If that request leaves or its gateway crashes, a waiting one takes over.
- Waiting requests on one gateway share a single check, so 500 of them do not send 500 commands each time.

### Smart routing

Only for `"model": "auto"`. A named model is used exactly as asked, or the app gets an error.

1. The candidates are `DEFAULT_MODEL` and `FALLBACK_MODELS`.
2. Models that cannot do the job are removed: no tool support when tools are needed, or not enough context length.
3. **First-word check**, for plain text with `reasoning_effort: "none"`, if the small model has a cut-off (`models.min_first_logprob`) and a large model is available:
   - The small model starts its answer as a stream with `logprobs: true`, even if the app did not ask for a stream.
   - Sure enough of the first word: it goes on, and nothing is lost.
   - Not sure: the gateway leaves the stream, which cancels the call. The large models go next, then the small one again without the check.
   - An unsure call is not a failure. The breaker counts a success, the attempt is saved as `unsure`, `x-gateway-fallback` stays `false`, and the charge is the safe upper limit for the prompt plus one word, not a whole reply.
   - No score in the reply: the small model keeps the request.
   - It runs after the cache lookup, so a saved answer asks no model.
   - The code is `sureEnough` and `tryModels` in `chat.service.ts`, and `canCheckFirstWord` in `router.service.ts`.
4. **Keyword rules**, for everything else. The prompt is scored by `router/score.ts`:

| Signal | Points |
| --- | --- |
| Over about 1,500 tokens (4 bytes counts as one token) | +2 |
| Code or a stack trace | +2 |
| The words compare, comparison, plan, prove, proof or debug | +2 |
| JSON with objects inside objects | +1 |
| Under about 300 tokens, with classify, categorize, extract, label or tag | -2 |

5. **A score of 2 or more puts `large` models first. Anything lower puts `small` models first.** The others stay in the list as backup.
6. The reason is saved, such as `score=4: code, reasoning` or `first word 60.7% sure, so large model`.

Details that matter:

- Code and words are looked for only in the user's messages. A system prompt repeats in every request and would skew every score.
- Only the first and last 2,000 characters of long text are scanned, because some patterns get very slow on long repetitive text.
- **The rules use no AI.** That is fast and free, but it does not understand meaning. "Why did the Roman Empire fall?" scores 0, and "What is my phone plan?" scores 2.
- **The rules were no better than a random choice** in either test. See [Results](#13-results-so-far). They stay for requests the first-word check was not tested on.
- `auto` uses only the fake models by default. For the local ones, set `DEFAULT_MODEL=local-4b` and `FALLBACK_MODELS=local-9b`.

### Load balancing

- A model can list several servers in `base_urls`. Each has its own slots, queue and breaker.
- The gateway takes two healthy servers at random and uses the less busy one. Comparing only two stops every gateway from rushing to the same "best" server.
- A retry avoids the server that just failed, if there is another.

### Slots and the queue

- Each server handles a fixed number of calls at once: 1 for a local model, 50 for a fake one.
- If all slots are busy, up to 20 requests wait, in order, for up to 10 seconds. After that the gateway tries the next model or returns 503.
- Slots and places in the queue expire by themselves, so a crashed gateway cannot hold them forever. A slot lasts for the time the request has left plus 30 seconds. A place in the queue lasts 2 seconds unless renewed.

### Retries and fallback

| Failure | What happens |
| --- | --- |
| 5xx or lost connection | One retry after 100 to 400 ms, then the next model |
| 429 | One retry if `Retry-After` is 2 seconds or less, otherwise the next model |
| Timeout, full queue, or paused model | The next model. With several servers, a paused one gets one retry on another server |
| 400 from the model | The error goes back to the app, because a retry cannot fix it |
| 401, 403 or 404 from the model | The server is paused at once, and the next model is used |
| The app's own limits are used up | The error goes back to the app |
| Invalid JSON | One repair on the same model, then the next model |

- Retries wait a random time, so many requests do not all retry at the same moment.
- If an app named one model and it fails, the app gets that model's own error. If every model for `auto` fails, it gets `all_models_failed`.

### Circuit breaker

Written by hand, because libraries keep the state inside one process and this one must be shared through Redis.

- **Closed:** normal. Results of the last 30 seconds are counted.
- **Open:** after at least 10 calls with half of them failed, the server is skipped for 20 seconds.
- **Half-open:** then exactly one test call is allowed across all gateways. Success closes the breaker. Failure opens it again.
- Cancelled calls say nothing about the model's health, so they are not counted.
- Without Redis, each gateway pauses a server by itself after 5 failures in a row.

### Streaming

- Answers are sent as server-sent events (SSE) as the model writes them.
- **Another model can take over only before the first token.** After that, a failure ends the stream with an error and no `[DONE]`, so two models' answers are never mixed.
- The model timeout covers only the wait for the first token. The 60-second deadline covers the whole stream.
- If the app disconnects, the model call is cancelled and its slot is freed.
- If the app reads slowly, the gateway waits, so answers do not pile up in memory. An app that stops reading still cannot hold a slot past the deadline.
- JSON answers are checked as a whole first, and then sent as a stream.

### JSON answers

- Supports `json_object` and `json_schema`. A schema can use draft 2020-12 (the default) or draft-07, up to 64 KB.
- If an answer is not valid, the model is shown its own answer and the problem, and gets one chance to fix it. Then the next model is tried. **An invalid answer is never returned.**
- An answer cut off by `max_tokens` is not repaired, because it would be cut off again.
- Schemas with `$async` are refused. See [section 11](#11-problems-found-and-fixed).

### Logs

- One row per request and one per model call, including failures.
- **The prompt's text is never stored**, only its hash and token counts.
- Logs go through a BullMQ queue in Redis and are then written to PostgreSQL. Saving the same log twice has no effect.

### When something is down

| Down | What the gateway does |
| --- | --- |
| One server or model | The breaker pauses it, and traffic moves on |
| Redis | Skips the cache. Each gateway allows 10% of an app's limits and one fixed 10% share of its remaining budget (`OUTAGE_SHARE`). The spending is added to Redis afterwards. Logs go straight to PostgreSQL |
| PostgreSQL | Apps and models read in the last 60 seconds still work. Logs wait in Redis |
| Both | Refuses requests with 503, because budgets cannot be checked. Logs wait in memory, up to 10,000 |
| One gateway | The others continue, because the state is in Redis |

The 10% share means up to 10 gateways cannot spend the same money twice during a Redis outage. After a failure, a store is skipped for one second, so an outage does not make every request wait for its own timeout.

### Metrics

Served on `http://127.0.0.1:9464/metrics`. Labels never hold a request ID or text from a request, because each new value would create a new series.

| Metric | Labels |
| --- | --- |
| `gateway_request_duration_seconds` | model, status |
| `gateway_first_token_seconds` | model |
| `gateway_tokens_total` | model, direction |
| `gateway_estimated_cost_total` | app |
| `gateway_cache_total` | result |
| `gateway_fallback_total` | from, to, reason |
| `gateway_model_calls_total` | model, result |
| `gateway_refused_keys_total` | none |
| `gateway_breaker_state` (0 closed, 0.5 testing, 1 open) | model, server |
| `gateway_queue_depth`, `gateway_active_slots` | model, server |

Cache hits use the label `cache` and not the model's name, or they would make the model look faster than it is.

The Grafana dashboard has 10 charts: requests per second, P95 latency, error rate, P95 time to first token, fallbacks, paused servers, waiting requests, cache hit rate, tokens and cost.

### Fake provider

Two fake models, `fake-a` (port 4001, small, no tools) and `fake-b` (port 4002, large, with tools). They are controlled with `POST /control`, reset with `POST /control/reset`, and report with `GET /control`.

| Setting | Effect |
| --- | --- |
| `delayMs` | Slow reply |
| `rate429`, `retryAfterSeconds`, `rate500`, `rateTimeout`, `rateBrokenJson` | Share of replies that fail this way, from 0 to 1 |
| `down` | Drops every connection |
| `failNext`, `brokenJsonNext` | The next N calls fail |
| `completionTokens` | Reply length |
| `omitUsage` | Leaves out the token counts |
| `chunkDelayMs`, `dropAfterChunks` | Slow or broken streams |
| `firstLogprob` | How sure the model is of its first word |

## 6. Data: PostgreSQL and Redis

### PostgreSQL tables

| Table | Columns |
| --- | --- |
| `apps` | id, name, requests_per_min, tokens_per_min, monthly_budget, cache_enabled |
| `api_keys` | id, app_id, key_hash, prefix, expires_at, revoked_at |
| `models` | id, name, upstream_name, provider, tier, base_urls, context_limit, supports_tools, max_slots, input_price, output_price, enabled, min_first_logprob |
| `requests` | id, app_id, prompt_hash, tier, route_reason, final_model_id, cache_hit, status, error_type, input_tokens, output_tokens, estimated_cost, latency_ms, first_token_ms, created_at |
| `attempts` | id, request_id, model_id, server, attempt_no, status, error_type, latency_ms, input_tokens, output_tokens, created_at |

`requests.latency_ms` includes waiting for a slot. `attempts.latency_ms` does not.

There are five migrations in `apps/gateway/src/db/migrations/`: first tables, apps and keys, second fake model, servers and audit, first-word check.

### Models in the database

| Name | Runs | Tier | Slots per server | Price in / out per million tokens |
| --- | --- | --- | --- | --- |
| `local-4b` | Ollama `qwen3.5:4b` | small | 1 | $0.05 / $0.20 |
| `local-9b` | Ollama `qwen3.5:9b` | large | 1 | $0.10 / $0.40 |
| `fake-a` | Fake provider | small | 50 | $0.05 / $0.20 |
| `fake-b` | Fake provider | large | 50 | $0.10 / $0.40 |

All have a context limit of 8,192 tokens. **The prices are placeholders.** Use real reference prices before quoting any savings.

### Redis keys

| Key | Holds | Kept for |
| --- | --- | --- |
| `limit:{app}:requests`, `limit:{app}:tokens` | Token buckets | 2 minutes idle |
| `budget:{app}:YYYY-MM` | Spent plus reserved, in billionths of a dollar | 40 days |
| `reservation:{app}:<call>` | What one call reserved | Until settled, at most 1 day |
| `cache:{hash}` | Saved answer | 1 hour |
| `flight:{hash}` | Single-flight lock | 3 seconds, renewed |
| `breaker:{server}` | State and recent results | 10 minutes idle |
| `slots:{server}:active`, `queue`, `leases`, `counter` | Slots and queue | Entries expire by themselves |
| `bull:usage-log:*` | Logs waiting to be saved | Until saved |

A server's ID is the model's ID plus a short hash of its URL.

**Redis database numbers:** 0 for development, 11 for load tests, 12 `answers.spec.ts`, 13 `reliability.spec.ts`, 14 `gateway.spec.ts`, 15 `multi-gateway.spec.ts`.

## 7. API

| Endpoint | Key | Purpose |
| --- | --- | --- |
| `POST /v1/chat/completions` | App | Ask a model |
| `GET /v1/models` | App | Models an app can name |
| `GET /health/live`, `GET /health/ready` | None | Health. `ready` fails only if both stores are down |
| `POST /admin/apps` | Admin | Create an app. Defaults: 60 requests and 100,000 tokens a minute, $1 a month, cache on |
| `POST /admin/apps/:id/keys` | Admin | Create a key, with an optional `expires_at` |
| `DELETE /admin/apps/:id/keys/:keyId` | Admin | Revoke a key |
| `GET /admin/models` | Admin | Models, with each server's breaker state |
| `PATCH /admin/models/:id` | Admin | `{"enabled": false}` turns a model off |
| `GET /admin/usage?days=30` | Admin | Requests, errors, cache hits, tokens and cost by day, app and model |

**Reply headers:** `x-gateway-model`, `x-gateway-fallback` (`true` if it was not the first choice), `x-gateway-cache` (`hit`, `miss` or `skip`), `x-request-id`.

**Errors** use the OpenAI shape. The main codes are:

| Code | Status |
| --- | --- |
| `invalid_api_key`, `invalid_admin_key` | 401 |
| `request_too_large` | 400 |
| `requests_per_min_exceeded`, `tokens_per_min_exceeded`, `budget_exceeded` | 429 |
| `queue_full`, `queue_timeout`, `model_unavailable`, `all_models_failed` | 503 |
| `limits_unavailable`, `settings_unavailable` | 503 |
| `deadline_exceeded`, `model_timeout` | 504 |
| `model_invalid_format`, `model_server_error`, `model_connection` | 502 |

## 8. Settings

In `.env`, which Git ignores. `.env.example` explains all of them except `SLOT_EXPIRY_MARGIN_MS`, which is only in `config.ts`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL`, `REDIS_URL`, `ADMIN_API_KEY` | Required | |
| `LISTEN_HOST` | `127.0.0.1` | Address to listen on. Must be `0.0.0.0` inside a container |
| `PORT`, `METRICS_PORT` | 3000, 9464 | Each gateway needs its own |
| `DEFAULT_MODEL`, `FALLBACK_MODELS` | `fake-a`, `fake-b` | Models `auto` can use |
| `REQUEST_DEADLINE_MS` | 60000 | Whole request |
| `PROVIDER_TIMEOUT_MS` | 40000 | One model call. Must be lower than the deadline |
| `DEFAULT_MAX_TOKENS` | 768 | Reply limit if the app sets none |
| `QUEUE_LIMIT`, `QUEUE_WAIT_MS` | 20, 10000 | Waiting for a slot |
| `SLOT_EXPIRY_MARGIN_MS` | 30000 | Extra time before a lost slot expires |
| `BREAKER_OPEN_MS` | 20000 | How long a failing server is skipped |
| `OUTAGE_SHARE` | 0.1 | Share of limits per gateway while Redis is down |
| `FAKE_PROVIDER_PORT`, `FAKE_PROVIDER_B_PORT` | 4001, 4002 | Fake models |

## 9. Code map

```
apps/
  gateway/
    src/
      main.ts, create-app.ts, app.module.ts   start-up and wiring
      config.ts                               settings
      chat/         main request flow, request parsing, streaming, GET /v1/models
      auth/         app keys and admin key
      admin/        admin endpoints
      settings/     reads apps and models, remembers them for 60 s in an outage
      router/       score.ts (rules), router.service.ts (model order)
      cache/        cache key, single-flight
      limits/       reserve and refund, cost, local limits during an outage
      admission/    slots and queue
      balancing/    picks a server
      reliability/  retry rules, circuit breaker
      providers/    model interface, OpenAI-style client, stream joining
      validation/   JSON checks and repair
      usage/        background log
      metrics/      Prometheus
      db/           tables and migrations
      redis.ts, timing.ts, gateway-error.ts, openai-error.filter.ts, health.controller.ts
    test/           4 test files and helpers
    load/           load tests
    router-eval/    compares routing methods on 600 questions. Its data/ folder is not in Git
  fake-provider/    fake models and their tests
compose.yaml        one-command start, with its own data
Dockerfile          images for the gateway and the fake provider
demo/               ask.ts (fallback check), outage.ts (traffic with an outage)
.github/workflows/  checks on every push
docs/               dashboard picture
infra/              development databases, Prometheus, Grafana dashboard
results/            load test and routing results
README.md           user guide
```

Lua scripts are in the `scripts.ts` file of `limits/`, `admission/`, `cache/` and `reliability/`.

**To add a paid provider later:** if its API is OpenAI-style, add a line in `providers/provider.factory.ts` and a row in `models`. API keys for providers are not supported yet, so that has to be added too. A different API needs a new class that implements `ModelProvider`.

## 10. What was done, week by week

| Commit | What |
| --- | --- |
| `40455c0` | Week 1: gateway, fake provider, Ollama, PostgreSQL log, Docker Compose |
| `a426706` | Week 2: API keys, admin, limits, budgets, slots, tests with 3 gateways |
| `3e2dbcb` | Timed-out calls are charged; lower default reply limit |
| `a91d74a` | Week 3: retries, fallback, breaker, streaming, outages |
| `b0808fc` | Logs wait in memory when both stores are down |
| `09cff8e` | Fixed slots that expired early |
| `5151261` | Fixed slots held by stalled readers, and the outage budget |
| `ad36b30` | Week 4: cache, router, JSON checks, load balancing, metrics, dashboard |
| `ce37a89` | Refuse async schemas; count cache hits separately |

**How each week was done:** build the part, write tests that try to break it, run it with real processes, fix what fails, commit locally, show the results, and push after approval.

**After Week 4 (1 January 2027)**

- Downloaded `qwen3.5:9b` and timed both local models.
- Discussed how to make routing stronger, which led to the learning router idea.
- Wrote the load tests.

**2 January 2027, in order**

1. **Load tests.** Ran all 8 against fake models (section 12 lists them). All passed their own sanity checks. 5 ran on battery and 3 plugged in, and each result file says which. The automatic tests passed before and after.
2. **Collected routing questions.** 600 public questions with known answers, from 6 datasets. 400 for learning, 200 hidden. Both local models answered all of them, and a script marked the answers.
3. **Embedding router: failed.** It finds the 40 most similar known questions and checks which model did better on them. On the 200 hidden questions it got 82%, but by sending 80% to the large model. A random choice with the same share does about as well. An embedding knows what a question is *about*, not how *hard* it is.
4. **Keyword rules: also no better than random.**
5. **Prompt clues: failed.** Tested 11 clues such as length, numbers, conditions and steps, on the learning questions only. They did 0.9 points worse than random.
6. **Looked at how others do it:** RouteLLM, LiteLLM, and papers on routing. Several use the small model's own confidence instead of the prompt (arXiv 2602.22090).
7. **First-word confidence: promising.** On the learning questions, `qwen3.5:4b` handing over to `qwen3.5:9b` beat random by 2.4 points. With `qwen3.5:0.8b` as the small model it did not work, because that model gets only 46% right alone.
8. **Fixed the cut-off, then tested on 600 new questions.** The settings were saved in `final-settings.json` first. None of the new questions were in the first set. The pass rule was also set first: clearly better than both the rules and random. **It passed**, and was scored only once.
9. **Checked Ollama's API.** Its docs suggested that only the native API returns logprobs. In fact `/v1/chat/completions` returns the same value, also while streaming: 12 of 12 questions matched. So the gateway needs no extra call. It starts the small model's answer and either continues it or stops it.
10. **Built it into the gateway**, with 15 new tests and one new migration.
11. **Checked it with the real models** through a running gateway (`router-eval/live.ts`). See section 13.

12. **One-command start.** `compose.yaml` is a separate Docker project (`llm-gateway-demo`), so it never touches the development database. After the migration, a small step changes the model addresses to the ones inside Docker. Tested from a clean copy of the files.
13. **Demo scripts and GitHub checks.** One job runs the build, type check and all tests. The other runs the one-command start and `demo/ask.ts`.
14. **Dashboard.** The first chart now shows requests by model, so a takeover is visible. The error chart goes from 0 to 100%. Paused servers moved to the top four charts.

**Files added or changed for the first-word check**

| File | Change |
| --- | --- |
| `src/router/router.service.ts` | Decides if the check applies (`canCheckFirstWord`) |
| `src/chat/chat.service.ts` | Reads the score, stops the small model, hands over (`sureEnough`, `tryModels`, `send`) |
| `src/db/migrations/1799100000000-first-word-check.ts` | Adds `models.min_first_logprob` and sets it for `qwen3.5:4b` |
| `src/db/entities.ts` | The new column, and the attempt status `unsure` |
| `fake-provider/src/server.ts` | `firstLogprob`, so tests can make the fake model sure or unsure |
| `test/answers.spec.ts` | The 15 new tests |
| `router-eval/confidence.ts`, `clues.ts`, `live.ts`, `final-settings.json` | The experiments, and the fixed settings |

**Git state**

- `b40a89c`: load test results and the first routing test. `26a7302`: the first-word test on 600 new questions. `6445013`: the check added to the gateway. `77a7ce3`: a fixed type check. `3da8755`: one-command start and demo scripts. `73f8447`: GitHub checks. `6d20652`: dashboard and docs.
- Everything up to `77a7ce3` is on `main` at GitHub (`Rathinkiran/LLM-Gateway`). Run `git status -sb` to see if anything newer is not pushed yet. Push only after the user says yes.

**State of this Mac when this was written**

- PostgreSQL, Redis, Prometheus and Grafana are running in Docker. The gateway, fake models and Ollama are stopped.
- The development database has all five migrations, and a few small test apps.
- Ollama has `qwen3.5:0.8b`, `qwen3.5:4b`, `qwen3.5:9b` and `nomic-embed-text`. The gateway needs only the 4b and 9b. The other two were for experiments that failed.
- `.env` exists and is filled in. It is not in Git.

## 11. Problems found and fixed

Good material for interviews. All are fixed.

| Problem | Cause | Fix |
| --- | --- | --- |
| One request could crash the whole gateway | A JSON Schema with `"$async": true` makes Ajv return a promise. That counted as valid, then failed with nobody handling it | Such schemas get 400 |
| A long-running call could lose its slot | Taking a shorter slot shortened the lifetime of the whole list | The list lives as long as its longest slot |
| An app that stopped reading a stream held a slot past the deadline | The gateway waited for it without a limit | The wait ends at the deadline |
| A budget could be overspent during a Redis outage | Each round of requests got a new share | One fixed share per outage |
| A log was lost when both stores stopped | It had nowhere to go | It waits in memory |
| Timed-out calls looked free | Their real cost was unknown | The full reservation is charged |
| `local-4b` nearly timed out from a cold start (39.8 s of 40 s) | The default reply limit was too long | Lowered to 768 tokens, which took 29.9 s |
| Cache hits made models look faster | They were counted under the model's name | They have their own label |
| Scoring could be slow on long text | Some patterns are slow on repetitive text | Only the start and end are scanned |
| A repair that was too large blamed the app with a 400 | A repair is longer than the original request | It moves to the next model |

**Found while measuring the routing (2 January 2027)**

| Problem | Cause | Fix |
| --- | --- | --- |
| A model run stopped at 549 of 600 and looked finished | Ollama gave up on an answer that repeated itself, and the script hid the error | Such answers count as wrong for both models. Line counts are checked before scoring |
| Right code answers were marked wrong | They had no quotes around the text | Marking fixed for both models, before the hidden questions were scored |
| Dataset downloads were refused (429) | Too many requests to Hugging Face | Fewer and slower requests, with saved pages |
| Confidence over several words could not be tested | Ollama 0.35 scores only the first word | Only the first word is used |
| Stopping an unsure model looked like a failure | Normal error handling would charge the full reply and count a fallback | "Unsure" is its own result: a small charge, no fallback, and a success for the breaker |

**Still true for `local-4b` and `local-9b`:** thinking can use up all of `max_tokens` before any answer is written. Send `"reasoning_effort": "none"`.

## 12. Run it and test it

Needs Node.js 24.11 or later, pnpm and Docker Desktop. On this Mac, `docker` is not on the PATH:

```bash
export PATH="$PATH:/Applications/Docker.app/Contents/Resources/bin"
```

### Start everything with one command

Needs only Docker. It has its own data, and uses ports 3000, 4001, 4002 and 9464.

```bash
docker compose up --build --detach --wait gateway
node --env-file-if-exists=.env demo/ask.ts       # checks fallback
node --env-file-if-exists=.env demo/outage.ts    # 75 seconds of traffic with an outage
docker compose down
```

### Start for development

```bash
cp .env.example .env   # new machine only; then set ADMIN_API_KEY (openssl rand -hex 32)
pnpm install
pnpm build
pnpm infra:up          # PostgreSQL and Redis
pnpm db:migrate
pnpm start:fake        # own terminal
pnpm start:gateway     # own terminal, http://127.0.0.1:3000
```

### Try it

```bash
source .env

# 1. Create an app, and copy its "id"
curl http://127.0.0.1:3000/admin/apps -H "authorization: Bearer $ADMIN_API_KEY" \
  -H 'content-type: application/json' -d '{"name":"demo"}'

# 2. Create a key, and copy "key" (shown only once)
curl http://127.0.0.1:3000/admin/apps/APP_ID/keys -H "authorization: Bearer $ADMIN_API_KEY" \
  -H 'content-type: application/json' -d '{}'

# 3. Ask
curl -i http://127.0.0.1:3000/v1/chat/completions -H 'authorization: Bearer YOUR_KEY' \
  -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Classify: my order is late"}]}'

# 4. Switch fake-a off and ask again: fake-b answers, with x-gateway-fallback: true
curl http://127.0.0.1:4001/control -H 'content-type: application/json' -d '{"down":true}'
curl -X POST http://127.0.0.1:4001/control/reset   # back to normal
```

### Local models and dashboard

```bash
OLLAMA_CONTEXT_LENGTH=8192 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 ollama serve
```

Run Ollama on macOS itself, not in Docker, so it can use the GPU. Then use `"model": "local-4b"` or `"local-9b"`.

```bash
pnpm monitoring:up     # dashboard at http://127.0.0.1:3001
pnpm monitoring:down
```

### Stop

Press Ctrl+C in the gateway, fake provider and Ollama terminals. Then run `pnpm infra:down`. The data is kept.

### Automatic tests

```bash
pnpm test                                    # builds, then runs all 155 tests; needs PostgreSQL and Redis
cd apps/gateway && pnpm exec tsc --noEmit    # type check, including the load tests
```

| File | Covers |
| --- | --- |
| `gateway.spec.ts` | Basic requests, keys, admin, limits, costs |
| `reliability.spec.ts` | Retries, fallback, breaker, streaming, outages |
| `answers.spec.ts` | Cache, keyword rules, first-word check, JSON checks, load balancing, metrics |
| `multi-gateway.spec.ts` | 3 real gateway processes racing for the same limits, budget, slots, breaker and cache |
| `fake-provider/test/server.spec.ts` | The fake models |

Tests use temporary databases and clean up afterwards.

143 are for the gateway and 12 for the fake provider. The first-word tests cover: sure and unsure answers, streamed and not; the charge for a stopped call; the large model failing afterwards; the small model failing first; a missing score; saved answers; and every kind of request that must skip the check.

### Try the first-word check

Start Ollama, and start the gateway with the local models:

```bash
DEFAULT_MODEL=local-4b FALLBACK_MODELS=local-9b pnpm start:gateway
```

Send `"model": "auto"` with `"reasoning_effort": "none"`. Look at `x-gateway-model` in the reply, and `route_reason` in the `requests` table.

### Routing experiments

Run from `apps/gateway`, with Ollama running. The questions and answers are in `router-eval/data/`, which is **only on this computer**. Without that folder, everything must be downloaded and answered again.

| Command | What it does | Time here |
| --- | --- | --- |
| `node router-eval/collect.ts prompts` | Downloads the questions | Minutes |
| `node router-eval/collect.ts run qwen3.5:4b` | One model answers all of them. Can be stopped and continued | About 35 min, and 60 min for `qwen3.5:9b` |
| `node router-eval/collect.ts embed`, then `evaluate.ts learn` and `evaluate.ts hidden` | The embedding router | |
| `node router-eval/clues.ts` | The prompt clues | |
| `node router-eval/confidence.ts first qwen3.5:4b`, then `report` | The first-word check on the learning questions | About 10 min |
| `node router-eval/confidence.ts lock` | Saves the cut-off. Refuses if it is already saved | |
| `node router-eval/confidence.ts final` | Scores the 600 new questions | Seconds |
| `node router-eval/live.ts 2` | 30 questions through a running gateway. Needs `GATEWAY_URL` and `GATEWAY_KEY` | About 10 min |

Put `ROUTER_SET=final` in front of `collect.ts` and `confidence.ts first` to work on the second set.

### Load tests

```bash
pnpm build
caffeinate -i pnpm load <name>    # one at a time; saves results/<name>.json
```

| Name | What it does |
| --- | --- |
| `generator` | Checks that the traffic sender itself keeps up, at 200 to 1,200 requests a second. No Docker needed |
| `ramp` | 100 to 800 requests a second through one gateway, to find where it slows down |
| `overhead` | Takes turns calling the model directly and through the gateway, 4 rounds each. Gives Z |
| `outage-with-fallback` | 8 s normal, 22 s with `fake-a` off, 26 s recovered. Gives X |
| `outage-without-fallback` | The same without a second model, for comparison |
| `overload` | 250 requests a second against slots that can serve 50 |
| `races` | 3 gateways: rate limit, budget and cache, 5 rounds each |
| `broken-json` | 20% broken answers, directly and through the gateway |

How they work:

- **Files:** `generator.ts` sends traffic and calculates percentiles, `stack.ts` starts everything, `scenarios.ts` has the tests, `run.ts` runs one and saves it.
- **Separate processes** for the sender, the fake models and each gateway, so they do not slow each other down.
- **Own data:** a temporary PostgreSQL database and Redis database 11. If that Redis database holds anything else, the test stops without changing it.
- **Steady rate:** requests are sent on schedule even if earlier ones are slow, and timed from when they were due. This stops a slow gateway from hiding its own delay.
- **Nothing is dropped:** a request with no answer counts as a failure.
- Each result also saves the commit, CPU, memory and whether the Mac was plugged in.

**Why these outage times:** the breaker stays open for 20 seconds, so a shorter test would miss the recovery.

## 13. Results so far

**Load tests, 2 January 2027** (saved in `results/`, at 400 requests a second unless noted)

| Test | Result |
| --- | --- |
| Added delay | 2.6 ms P50, 3.2 ms P95. Measured again with the new code; it was 2.5 and 2.8 before. The fake models have no cut-off, so the check itself does not run in this test |
| First model down for 22 s | 8,799 of 8,799 succeeded. P95 426 ms during the outage |
| The same without a second model | 0% during the outage |
| Ramp to 800 a second | 100% succeeded. P95 is flat to 600, then rises to 114 ms |
| Overload, 5 times capacity | 47.6 of 50 answers a second. Refusals take 3.2 ms P95 |
| Races on 3 gateways, 5 runs | Limit exact, no overspending, 1 model call for 500 identical requests |
| 20% broken JSON | 99.8% valid, against 80.4% directly. 0 broken answers returned |

**First-word routing, 600 new questions** (`results/router-confidence.json`)

| Method | Right | Sent to the large model |
| --- | --- | --- |
| Always small | 80.2% | 0% |
| Keyword rules | 80.5% | 18% |
| **First-word check** | **84.0%** | **39%** |
| Always large | 85.0% | 100% |

- The cut-off was chosen on the 400 learning questions, then fixed in `router-eval/final-settings.json` before this set was scored once.
- Over the rules: +3.5 points (1.3 to 5.7). Over random: +1.9 (0.5 to 3.4). Against always large: -1 (-2.7 to 0.7).
- **Live check** (`results/router-live.json`): 30 questions through a running gateway with both real models. Same choice as the test 30 of 30 times, and 10 went to the large model.
- **It is slower than always using the large model on this Mac:** 5.7 s against 3.6 s with 1 model loaded, and 5.8 s against 4.2 s when Ollama may keep 2. Both do not fit in 16 GB, so each switch reloads a model. The second run was partly or fully on battery with almost full swap. Do not claim that routing is faster.
- `estimatedSeconds` in `router-confidence.json` assumes both models stay loaded. It is not a measurement.
- This set is used up too. Do not tune the cut-off on it.
- Run it again: `ROUTER_SET=final` with `collect.ts` and `confidence.ts`, then `confidence.ts final`. `live.ts` checks a running gateway.
- Also tried on the learning questions, and failed: 11 clues from the prompt text, and `qwen3.5:0.8b` as the small model (46% right alone).

**Embedding router, 200 hidden questions** (`results/router.json`)

| Method | Right | Sent to the large model |
| --- | --- | --- |
| Always small | 75.5% | 0% |
| Always large | 82.0% | 100% |
| Keyword rules | 78.0% | 17% |
| Learning router | 82.0% | 80% |

- The bar, set before scoring the hidden questions: beat both the rules and a random choice with the same share of large calls, with the whole 95% range above zero. The learning router got +1.3 points over random, range -0.2 to 2.9, so it failed.
- The models agree on 85% of questions, so choosing between them cannot gain much.
- The hidden questions are now used. Do not tune a router and score it on them again. Collect new ones.
- Not tried: models that are further apart.

**Earlier one-off runs**

These are not saved as result files.

| Test | Result |
| --- | --- |
| Automatic tests, end of Week 4 | 140 of 140 passed. Rerun on 1 January 2027 with the load tests added, same result |
| 500 identical requests, 3 gateways | 1 model call, 499 cache hits |
| 1,000 requests with 20% broken JSON | 998 valid, 2 errors, 0 broken answers returned |
| 300 requests, 3 servers, one slow | Slow one got 21, the others 136 and 143 |
| Repeated `local-4b` JSON request | 1.6 s, then 33 ms from the cache |
| Traffic sender, straight to a fake model | 1,200 a second, all successful. On battery, so not kept |

**Local models on this Mac (Apple M4, 16 GB), thinking off unless noted**

| Test | `local-9b` | `local-4b` |
| --- | --- | --- |
| Short answer, model loaded | 0.9 s | 0.8 s |
| Short answer, model not loaded | 5 to 9 s | 3.2 to 3.5 s |
| Small JSON answer | 3.1 s (10.9 s through the gateway) | 3.7 to 4.6 s |
| 3,250-token prompt, one-sentence answer | 23 s | Not measured |
| 300-token answer, Mac busy | 48.5 s | Not measured |
| 768-token answer | 47.9 s | About 30 s, and 64 s with the Mac busy |
| 768 tokens with thinking, Mac busy | 110 s | Not measured |

- **`local-9b` only suits short answers here.** The limit is 40 s, and its 300-token and 768-token answers timed out through the gateway.
- Its speed went from about 16 tokens a second to 6 or 7. macOS was scanning photos and memory was nearly full. That is the likely cause, but it was not proven.
- The Mac fell asleep during one run and spoiled it, so use `caffeinate -i`.
- `local-9b` once gave Paris a population of 2,161,000,000,000,000. The JSON was valid. **The gateway checks the format, not the facts.**

## 14. What is left

### Checklist

- [x] Weeks 1 to 4
- [x] Step 1: run the load tests
- [x] Step 2: save and report the results
- [x] Step 3: routing: the embedding router failed its test, the first-word check passed and was added
- [ ] **Step 4: presentation** <- nearly done

### Step 4: presentation

- [x] One-command start
- [x] GitHub checks written. **They only run after a push.** Look at the first run. The tests use short waits (200 to 700 ms), so a slow GitHub computer could make one fail by chance
- [x] README diagram and dashboard picture
- [x] Demo video recorded. It is not in Git, because of its size. On this Mac it is `~/Downloads/llm-gateway-demo.mp4`
- [ ] Add the video to the README: edit it on github.com and drag the file in
- [ ] GitHub page: description and topics, under the gear next to "About"
- [ ] Resume: add the repository link

### Ideas to improve the routing

Each needs new hidden questions. Both sets so far are used up.

- **A larger gap between the models.** `qwen3.5:9b` is only about 5 points better than `qwen3.5:4b`, which limits what any router can gain. A paid large model would show more, but needs API keys for providers, which are not supported yet.
- **JSON, tools and thinking.** Test the check there, or find another signal. They use the keyword rules today, which did not beat random.
- **Speed with both models loaded.** Needs more memory, two computers, or a hosted large model.
- **Maths.** The check sent 58% of maths questions to the large model but reached only 88%, against 94% for the large model alone. This is its weakest subject.
- **A cut-off per app**, so an app can choose between quality and speed.

### Optional

- Send the same 20 requests to Ollama with `OLLAMA_NUM_PARALLEL` at 1, then 2. Compare total time, time to first token and memory.
- Separate queues for large and small prompts.
- Shadow mode: log what a new routing rule would choose, without using it.
- Add the routing choice to the Grafana dashboard. The metric `gateway_model_calls_total` already has the result `unsure`.

## 15. Known limits

- Everything runs on one computer, with one Redis and one PostgreSQL. Several gateways can run, but those two are single copies.
- The gateway has no HTTPS and listens only on this computer, unless `LISTEN_HOST` is changed. Put a proxy with HTTPS in front before exposing it.
- Prices are placeholders, so cost is an estimate.
- The first-word check is proven only for `qwen3.5:4b` with `qwen3.5:9b`, short English questions and thinking off. Another small model needs its own cut-off.
- With `local-4b` and `local-9b` on a 16 GB Mac, the first-word check costs time, because the models take turns in memory.
- An unsure request waits for two models: the first word of the small one, then the whole answer of the large one.
- Cached answers are stored in Redis, and on its disk, for an hour.
- JSON Schemas come from apps, and a slow `pattern` could hold up the gateway. Give keys only to trusted apps.
- If a gateway crashes during a call, that reservation stays charged. This wastes a little budget but never overspends it.
- If a gateway crashes during a Redis outage, Redis never learns what it spent. PostgreSQL still has it.
- Calls that were running when Redis failed can take an app slightly over its budget.
- Logs waiting in memory are lost if the gateway stops while both stores are down.
- Model names in the code and tests are for this setup. There is no deployment.

## 16. Interview answers

| Question | Short answer |
| --- | --- |
| Why not use LiteLLM? | In a company I would consider it first. I built this to understand the failure cases, and I can explain and test each decision |
| Why Redis and Lua? | Several gateways share one limit, and Lua makes check-and-subtract one step |
| How do you stop overspending? | Reserve the most a call can cost, then refund the rest |
| What if a model returns 429? | Wait if `Retry-After` is short, otherwise use another model. The breaker stops repeated calls |
| What if Redis goes down? | The cache is skipped, and each gateway uses a small fixed share of the limits |
| Can one app see another's answer? | No. The app ID is part of the cache key |
| What if a stream fails halfway? | It ends with an error. Fallback happens only before the first token |
| How does smart routing work? | The small model starts the answer. If it is not sure of its first word, I stop it and the large model answers. The sure ones lose no time, because the same answer just continues |
| How do you know routing works? | I fixed the cut-off on 400 questions, then tested once on 600 new ones. It got 84% right, against 85% for always using the large model, with 61% fewer large calls. My keyword rules got 80.5%, no better than random, and an embedding router also failed, so I replaced the rules where I could prove it |
| What about many more users? | Gateways hold no important state, so more can be added. The models are the real limit, so extra work is refused early |
| What was the worst bug? | One JSON Schema could crash the gateway. See section 11 |

## 17. Rules for the next chat

- Commits carry **only the user's name**: no Claude co-author line, and no "Generated with Claude Code" line in pull requests. The Git name and email are already set for this repo.
- Commit locally, show the results, and push only after the user says yes.
- Explain things in simple, short language.
- Stop only programs started in that chat.
- Never print or commit `.env`.
- Never claim a number that no saved test supports. In particular, do not say the routing is faster: on this Mac it is slower.
- Do not tune the routing on either question set again. Both are used up.

**To start, say:** "Read HANDOFF.md and finish Step 4 in section 14."
