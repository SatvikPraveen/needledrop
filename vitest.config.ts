import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    // The integration tests run ffmpeg; a cold start on a busy machine is slow.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
