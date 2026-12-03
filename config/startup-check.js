// Refuses to start in production with a secret an attacker could guess.
//
// A JWT signing secret shorter than 32 characters can be brute-forced offline from a single
// captured token, after which anyone could mint a token for any account id.
// Outside production it only warns, so local development keeps working.

const MIN_JWT_SECRET = 32;

const checkProductionConfig = (env = process.env, log = console) => {
  const problems = [];
  const secret = String(env.JWT_SECRET || env.JWT_SECRET_KEY || env.SECRET_KEY || "").trim();

  if (secret.length < MIN_JWT_SECRET) {
    problems.push(
      `JWT_SECRET is ${secret.length ? "too short" : "not set"}: use at least ${MIN_JWT_SECRET} random characters ` +
        "(for example: node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\")."
    );
  }

  if (!String(env.GOOGLE_CLIENT_ID || "").trim()) {
    log.warn("GOOGLE_CLIENT_ID is not set: Google sign-in is disabled.");
  }

  // Not fatal (a single instance is fine on memory counters), but worth saying loudly.
  if (String(env.NODE_ENV).toLowerCase() === "production" && !String(env.REDIS_URL || "").trim()) {
    log.warn(
      "REDIS_URL is not set: rate limits are counted per process. With more than one server instance " +
        "(or after restarts) attackers get a multiple of every limit. Set REDIS_URL to share them."
    );
  }
  if (String(env.NODE_ENV).toLowerCase() === "production" && !String(env.CORS_ORIGINS || "").trim()) {
    log.warn("CORS_ORIGINS is not set: cookie sign-in cannot work and any site may call the API from a browser.");
  }

  if (problems.length === 0) return;

  if (String(env.NODE_ENV).toLowerCase() === "production") {
    throw new Error("Insecure production configuration. " + problems.join(" "));
  }

  for (const problem of problems) log.warn("SECURITY WARNING (would block production): " + problem);
};

module.exports = { checkProductionConfig, MIN_JWT_SECRET };
