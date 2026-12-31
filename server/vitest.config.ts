import { defineConfig } from 'vitest/config';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  resolve: { alias: { '@shared': fileURLToPath(new URL('../src/api', import.meta.url)), '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  test: { testTimeout: 30_000, hookTimeout: 60_000, fileParallelism: false },
});
