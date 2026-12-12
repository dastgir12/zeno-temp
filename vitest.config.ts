import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts'],
    environment: 'node',
    // No test may reach the network. The DMpro suite let two files hit x.com
    // live; that is banned here so CI stays deterministic.
    testTimeout: 10_000,
    // Building a Fastify server with the OpenAPI document for every route,
    // or clearing an emulator project, can exceed the 10 s default when
    // many test files run in parallel on a loaded machine.
    hookTimeout: 60_000,
  },
});
