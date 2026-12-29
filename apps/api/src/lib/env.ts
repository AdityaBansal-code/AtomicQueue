import "dotenv/config";
import { z } from "zod";


const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  PORT: z.coerce.number().int().positive().default(4000),
  BIND_HOST: z.string().min(1).optional(),
  FRONTEND_URL: z.string().min(1, 'FRONTEND_URL is required'),
  // Signs/verifies the session cookie (sessions are stored in Redis, not JWT).
  SESSION_COOKIE_SECRET: z.string().min(1, 'SESSION_COOKIE_SECRET is required'),
  SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(604800), // 7-day sliding TTL
  MAGIC_LINK_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  // Optional: unset in local dev falls back to a console-log stub
  // sender (see notifications.service.ts) instead of failing startup.
  RESEND_API_KEY: z.string().min(1).optional(),
  RESEND_FROM_EMAIL: z.email().optional(),
  // AI no-show scoring (architecture doc §10). Optional: unset means
  // the scoring job silently no-ops and `Booking.noShowRiskNote` stays
  // null — AI is never load-bearing here.
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
});

// `.env.example` tells people to leave optional values blank (`KEY=`), which
// dotenv loads as "" — treat blank values as unset so they hit `.optional()`
// / `.default()` instead of failing validation (e.g. z.email() on "").
const rawEnv = Object.fromEntries(
  Object.entries(process.env).filter(([, v]) => v !== undefined && v.trim() !== ""),
);

const result = envSchema.safeParse(rawEnv);

if (!result.success) {
  console.error("Invalid environment variables:");
  console.error(z.treeifyError(result.error));
  process.exit(1);
}

export const env = result.data;

/**
 * A hard-fail-worthy misconfiguration that only bites in production —
 * kept out of the schema so local dev stays zero-config, enforced here
 * where `NODE_ENV` is known. `SESSION_COOKIE_SECRET` shipping as the
 * committed dev placeholder in prod would let anyone forge a cookie
 * signature.
 */
if (
  env.NODE_ENV === "production" &&
  (env.SESSION_COOKIE_SECRET === "dev-session-secret-change-me" ||
    env.SESSION_COOKIE_SECRET.length < 16)
) {
  console.error(
    "SESSION_COOKIE_SECRET must be set to a strong, unique value in production.",
  );
  process.exit(1);
}

/**
 * The console-log email fallback (notifications.service.ts's
 * `DevelopmentEmailSender`) prints the message body — which includes the
 * raw magic-link token for a booking-management link — to stdout. That's
 * fine for local dev, but in production it would write customer access
 * tokens into the log stream and silently send no real email. Require a
 * real provider there.
 */
if (
  env.NODE_ENV === "production" &&
  !(env.RESEND_API_KEY && env.RESEND_FROM_EMAIL)
) {
  console.error(
    "RESEND_API_KEY and RESEND_FROM_EMAIL must both be set in production — " +
      "the dev console-log email fallback would expose magic-link tokens in logs.",
  );
  process.exit(1);
}
