import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';
import { TEST_DATABASE_URL } from '../../test/global-setup';

export default defineConfig({
  plugins: [swc.vite()],
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: '../../test/global-setup.ts',
    env: { DATABASE_URL: TEST_DATABASE_URL },
    testTimeout: 30000,
    fileParallelism: false,
  },
});
