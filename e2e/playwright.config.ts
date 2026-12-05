import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end: a customer pays on the hosted checkout, a merchant works the case in the
 * dashboard, all against the built apps and a real API process with MongoDB and Redis.
 *
 *   docker compose up -d --wait && npm run build && npm run e2e
 *
 * Razorpay is a local stub (stub/razorpay.ts) unless RAZORPAY_E2E_KEY_ID is set; then
 * tests/razorpay-live-test-mode.spec.ts pays through Razorpay's real test mode instead.
 * Ports 4100, 5183, 5184 and 9300 keep clear of the development servers.
 */
const API = "http://localhost:4100";
const realRazorpay = Boolean(process.env.RAZORPAY_E2E_KEY_ID);

export default defineConfig({
  testDir: "tests",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    trace: "retain-on-failure",
    // RECORD=1 keeps a video of every test: the demo recording in the README comes from it
    video: {
      mode: process.env.RECORD ? "on" : "retain-on-failure",
      size: { width: 1100, height: 760 },
    },
    // ...slowed down enough to follow
    launchOptions: { slowMo: process.env.RECORD ? 700 : 0 },
    viewport: { width: 1100, height: 760 },
  },
  projects: [
    realRazorpay
      ? {
          name: "razorpay-test-mode",
          testMatch: /razorpay-live-test-mode/,
          use: devices["Desktop Chrome"],
        }
      : { name: "chromium", testIgnore: /razorpay-live-test-mode/, use: devices["Desktop Chrome"] },
  ],
  webServer: [
    ...(realRazorpay
      ? []
      : [
          {
            command: "tsx stub/razorpay.ts",
            url: "http://localhost:9300/health",
            reuseExistingServer: false,
          },
        ]),
    {
      command: "tsx stub/api.ts",
      url: `${API}/health/ready`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "npm run preview -w @payguard/checkout -- --port 5184 --strictPort",
      cwd: "..",
      url: "http://localhost:5184",
      env: { PAYGUARD_API_URL: API },
      reuseExistingServer: false,
    },
    {
      command: "npm run preview -w @payguard/dashboard -- --port 5183 --strictPort",
      cwd: "..",
      url: "http://localhost:5183",
      env: { PAYGUARD_API_URL: API },
      reuseExistingServer: false,
    },
  ],
});
