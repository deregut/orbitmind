/**
 * Environment contract, validated once at boot. Missing or weak secrets are a
 * hard failure: an empty SESSION_SECRET would make every JWT forgeable, and a
 * missing ENCRYPTION_KEY would make the vault unusable.
 */

export interface EnvConfig {
  databaseUrl: string;
  sessionSecret: string;
  encryptionKey: string;
  webOrigins: string[];
  isProduction: boolean;
  schedulerToken: string | null;
}

let cached: EnvConfig | null = null;

export function loadEnvConfig(env: NodeJS.ProcessEnv = process.env): EnvConfig {
  const errors: string[] = [];
  const databaseUrl = env.DATABASE_URL ?? "";
  const sessionSecret = env.SESSION_SECRET ?? "";
  const encryptionKey = env.ENCRYPTION_KEY ?? "";

  if (!databaseUrl) errors.push("DATABASE_URL is required");
  if (sessionSecret.length < 32) {
    errors.push("SESSION_SECRET must be at least 32 characters (openssl rand -base64 32)");
  }
  if (encryptionKey.length < 32) {
    errors.push("ENCRYPTION_KEY must be at least 32 characters (openssl rand -hex 32)");
  }
  const schedulerToken = env.SCHEDULER_TOKEN ?? null;
  if (schedulerToken !== null && schedulerToken.length < 24) {
    errors.push("SCHEDULER_TOKEN, when set, must be at least 24 characters");
  }
  if (errors.length) {
    throw new Error(`Invalid environment:\n  - ${errors.join("\n  - ")}`);
  }

  const webOrigins = (env.WEB_ORIGIN ?? "")
    .split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);

  return {
    databaseUrl,
    sessionSecret,
    encryptionKey,
    webOrigins,
    isProduction: env.NODE_ENV === "production",
    schedulerToken,
  };
}

export function getEnvConfig(): EnvConfig {
  if (!cached) cached = loadEnvConfig();
  return cached;
}

/** Test hook. */
export function resetEnvConfig(): void {
  cached = null;
}
