import { defineConfig } from '@playwright/test';
import { httpsGlobalMS, httpsTestMS } from './e2e/https';

export default defineConfig({
  testDir: './e2e',
  testMatch: 'https.spec.ts',
  globalSetup: './e2e/https.ts',
  workers: 1,
  retries: 0,
  timeout: httpsTestMS,
  globalTimeout: httpsGlobalMS,
  use: { trace: 'off', ignoreHTTPSErrors: false, viewport: { width: 1440, height: 960 } },
});
