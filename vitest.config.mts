import { defineConfig } from 'vitest/config'
import tsconfigPaths from 'vite-tsconfig-paths'

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // The first import of Payload takes seconds on a busy machine, and a red run now blocks a deployment.
    testTimeout: 20_000,
  },
})
