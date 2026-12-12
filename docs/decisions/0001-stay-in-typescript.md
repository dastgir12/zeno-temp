# 0001: Stay in TypeScript

**Status:** accepted, 2026-09-09

## Context

DMpro's automation worker is 23,500 lines of TypeScript with 8,300 lines of
passing tests. The question was whether the API rebuild should move to
Python, Go or Rust.

## Decision

TypeScript on Node 22. Fastify instead of Express. The X client becomes its
own package.

## Reasons

- The risk is in undocumented X behaviour learned in production over eight
  months: error-code mapping, cookie rotation, soft rate limits, header order,
  query-id recovery. A rewrite rediscovers each one.
- Nothing in the stack favours another language. Throughput is capped by
  design at 30 requests per minute per account. The TLS impersonation sidecar
  is a Go binary regardless of host language.
- Python is the only credible alternative because the code was ported from
  Scweet and twikit, but that trades 8,300 lines of tests for slightly closer
  upstream tracking. Go and Rust would be full rewrites with no upside.

## Consequences

The 221 existing tests port with the code. Fastify with Zod gives typed
routes and a generated OpenAPI document for free.
