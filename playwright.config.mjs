import { defineConfig } from '@playwright/test';

const port = Number(process.env.PLAYWRIGHT_PORT ?? 4321);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
    testDir: './tests/e2e',
    testMatch: '**/*.spec.mjs',
    globalSetup: './tests/e2e/warm-up.mjs',
    timeout: 30_000,
    retries: process.env.CI ? 2 : 0,
    use: {
        baseURL,
        trace: 'on-first-retry',
    },
    webServer: {
        command: `bun run dev --host 127.0.0.1 --port ${port}`,
        url: baseURL,
        env: {
            ASTRO_DEV_BACKGROUND: '0',
        },
        timeout: 120_000,
        reuseExistingServer: false,
    },
});
