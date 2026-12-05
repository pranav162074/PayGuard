import { Redis } from "ioredis";
import mongoose from "mongoose";

/**
 * Starts the built API (apps/api/dist) for the end-to-end tests: on its own database, which
 * is emptied first, and against the Razorpay stub. Every run starts from nothing.
 */
const env = process.env;
const mongoUrl =
  env.E2E_MONGO_URL ??
  "mongodb://localhost:27018/payguard_e2e?replicaSet=rs0&directConnection=true";
const redisUrl = env.E2E_REDIS_URL ?? "redis://localhost:6381/7";

const connection = await mongoose.createConnection(mongoUrl).asPromise();
await connection.dropDatabase();
await connection.close();
const redis = new Redis(redisUrl);
await redis.flushdb();
redis.disconnect();

Object.assign(env, {
  NODE_ENV: "development",
  LOG_LEVEL: "warn",
  PORT: env.E2E_API_PORT ?? "4100",
  MONGO_URL: mongoUrl,
  REDIS_URL: redisUrl,
  CHECKOUT_URL: env.E2E_CHECKOUT_URL ?? "http://localhost:5184",
  CORS_ORIGINS: env.E2E_DASHBOARD_URL ?? "http://localhost:5183",
  // Razorpay's real test mode when its keys are given (from your shell, never committed);
  // otherwise the stub
  ...(env.RAZORPAY_E2E_KEY_ID
    ? {
        RAZORPAY_API_URL: "https://api.razorpay.com/v1",
        RAZORPAY_TEST_KEY_ID: env.RAZORPAY_E2E_KEY_ID,
        RAZORPAY_TEST_KEY_SECRET: env.RAZORPAY_E2E_KEY_SECRET,
      }
    : {
        RAZORPAY_API_URL: `http://localhost:${env.RAZORPAY_STUB_PORT ?? "9300"}/v1`,
        RAZORPAY_TEST_KEY_ID: "rzp_test_e2estub0001",
        RAZORPAY_TEST_KEY_SECRET: "e2e-stub-secret-not-a-real-key",
      }),
  // Never a paid model in tests
  AI_PROVIDER: "none",
  GEMINI_API_KEY: "",
});

// The build, not the source: what ships is what's tested (a variable, so TypeScript doesn't
// look for the build's types)
const server = "../../apps/api/dist/server.js";
await import(server);
