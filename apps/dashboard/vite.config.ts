import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The merchant dashboard. In development it forwards /v1 to the API, so the browser talks
// to one origin: the refresh cookie (path /v1/auth) is first-party and no CORS is needed.
// Its origin, http://localhost:5173, is the API's default CORS_ORIGINS for refresh/logout.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/v1": process.env.PAYGUARD_API_URL ?? "http://localhost:4000" },
  },
  preview: { port: 5173, strictPort: true },
  test: {
    environment: "jsdom",
    include: ["tests/**/*.test.{ts,tsx}"],
  },
});
