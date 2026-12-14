/**
 * Local development / `npm start` bootstrap.
 * Vercel uses `src/app.ts`'s default export instead (zero-config Express entry).
 */
import { env } from "./config/env.js";
import app from "./app.js";
import { logServerError } from "./services/telemetry.js";
import { appleConfigProblems } from "./services/appleStore.js";
import { stripeConfigProblems } from "./services/checkout.js";

async function start(): Promise<void> {
  const server = app.listen(env.port, () => {
    console.log(`narsil-museum-backend listening on http://localhost:${env.port}`);
    console.log(`  catalog: Supabase (ingested from ${env.museum.sources.join(", ")})`);
    console.log(`  App Store: ${env.apple.environment} (falls back to Sandbox)`);
    for (const problem of appleConfigProblems()) {
      console.error(`  [apple] CONFIG PROBLEM: ${problem}`);
    }
    const stripeMode = /_live_/.test(env.stripe.secretKey) ? "LIVE" : /_test_/.test(env.stripe.secretKey) ? "TEST" : "not set";
    console.log(
      `  Stripe: ${stripeMode}` +
        (env.stripe.publishableKey ? " (publishable key served to the app)" : " (app uses its built-in key)"),
    );
    for (const problem of stripeConfigProblems()) {
      console.error(`  [stripe] CONFIG PROBLEM: ${problem}`);
    }
  });

  const shutdown = (signal: string) => {
    console.log(`\n${signal} received — shutting down.`);
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // A forgotten await shouldn't vanish silently — log it to Insights too.
  process.on("unhandledRejection", (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    console.error("[unhandledRejection]", err.message);
    logServerError(err.message, "unhandledRejection", err.stack);
  });
}

start().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});