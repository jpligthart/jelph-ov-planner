import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";

// npm workspaces run from apps/<name>, so also look for the repo-root .env.
// Existing env vars (e.g. Docker env_file) always win.
loadEnv({
  path: [".env", fileURLToPath(new URL("../../../.env", import.meta.url))],
  quiet: true,
});
import Fastify, { type onRequestHookHandler } from "fastify";
import {
  NsApiError,
  createNsClientFromEnv,
  createTransitousClientFromEnv,
  findConnectionAlternatives,
  parsePlaceString,
  planRoute,
  searchPlaces,
  searchStations,
  toPublicPlanResult,
} from "@jelph/planner";
import { z } from "zod";
import { registerAuth } from "./auth.js";
import { RequestBudget, limitFromEnv } from "./budget.js";

const PlanBodySchema = z.object({
  from: z.string().min(1).max(300),
  to: z.string().min(1).max(300),
  dateTime: z.string().max(64).optional(),
  searchForArrival: z.boolean().optional(),
  maxWalkMeters: z.number().int().positive().max(5000).optional(),
  maxNearby: z.number().int().positive().max(5).optional(),
  topK: z.number().int().positive().max(20).optional(),
  earlierMinutes: z.number().int().min(0).max(30).optional(),
});

const AlternativesBodySchema = z.object({
  fromLat: z.number().min(-90).max(90),
  fromLng: z.number().min(-180).max(180),
  toLat: z.number().min(-90).max(90),
  toLng: z.number().min(-180).max(180),
  readyAt: z.string().max(64),
  arrival: z.string().max(64),
  plannedDeparture: z.string().max(64).optional(),
  plannedScheduledDeparture: z.string().max(64).optional(),
  plannedModality: z.string().max(64).optional(),
  maxWalkMeters: z.number().int().positive().max(5000).optional(),
});

const SearchQuerySchema = z.object({
  q: z.string().min(1).max(200),
  limit: z.coerce.number().int().positive().max(50).optional(),
});

const port = Number(process.env.PORT ?? "3000");
const host = process.env.HOST ?? "0.0.0.0";

// The NS API allows 300 requests per 5 minutes for free keys. A plan fans out
// into up to ~15 NS calls (place lookups, nearby stations, 3x3 trip searches);
// a search is one call. Defaults: 12 x 15 + 100 = 280, just under 300.
const BUDGET_WINDOW_MS = 5 * 60 * 1000;
const planBudget = new RequestBudget(
  limitFromEnv("PLAN_LIMIT_PER_5_MIN", 12),
  BUDGET_WINDOW_MS,
);
const searchBudget = new RequestBudget(
  limitFromEnv("SEARCH_LIMIT_PER_5_MIN", 100),
  BUDGET_WINDOW_MS,
);

// On by default only in production (the Docker image), so local dev and
// testing never hit the budget. RATE_LIMIT_ENABLED=true/false overrides.
const rateLimitEnabled =
  (process.env.RATE_LIMIT_ENABLED ??
    String(process.env.NODE_ENV === "production")) === "true";

function withBudget(budget: RequestBudget): onRequestHookHandler {
  return async (request, reply) => {
    if (!rateLimitEnabled) return;
    const result = budget.take();
    if (result.ok) return;
    request.log.warn({ url: request.url, ...result }, "request budget exhausted");
    return reply
      .code(429)
      .header("Retry-After", String(result.retryAfterSeconds))
      .send({
        error: "Even te druk bij de reisplanner. Probeer het zo opnieuw.",
        retryAfterSeconds: result.retryAfterSeconds,
      });
  };
}

const app = Fastify({
  logger: true,
});

app.get("/health", async () => ({ ok: true }));

await registerAuth(app);

app.get("/api/stations", { onRequest: withBudget(searchBudget) }, async (request, reply) => {
  const parsed = SearchQuerySchema.safeParse(request.query);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid query",
      details: parsed.error.flatten(),
    });
  }

  const client = createNsClientFromEnv();
  const stations = await searchStations(
    client,
    parsed.data.q,
    parsed.data.limit ?? 10,
  );
  return { stations };
});

app.get("/api/places", { onRequest: withBudget(searchBudget) }, async (request, reply) => {
  const parsed = SearchQuerySchema.safeParse(request.query);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Invalid query",
      details: parsed.error.flatten(),
    });
  }

  const client = createNsClientFromEnv();
  const places = await searchPlaces(client, parsed.data.q, {
    limit: parsed.data.limit ?? 10,
  });
  return { places };
});

app.post("/api/plan", { onRequest: withBudget(planBudget) }, async (request, reply) => {
  const parsed = PlanBodySchema.safeParse(request.body);
  if (!parsed.success) {
    return reply.code(400).send({
      error: "Ongeldige invoer. Check van- en naaradres.",
    });
  }

  const client = createNsClientFromEnv();
  const result = await planRoute(client, {
    from: parsePlaceString(parsed.data.from),
    to: parsePlaceString(parsed.data.to),
    dateTime: parsed.data.dateTime,
    searchForArrival: parsed.data.searchForArrival,
    maxWalkMeters: parsed.data.maxWalkMeters,
    maxNearby: parsed.data.maxNearby,
    topK: parsed.data.topK,
    earlierMinutes: parsed.data.earlierMinutes,
  });

  const publicResult = toPublicPlanResult(result);
  request.log.info(
    {
      planDebug: publicResult.debug,
      from: publicResult.from.label,
      to: publicResult.to.label,
      optionCount: publicResult.options.length,
    },
    "plan completed",
  );

  // UI payload without technical debug block.
  const { debug: _debug, ...uiResult } = publicResult;
  return uiResult;
});

// Only Transitous, no NS calls; asked for when someone opens a trip.
app.post(
  "/api/alternatives",
  { onRequest: withBudget(searchBudget) },
  async (request, reply) => {
    const parsed = AlternativesBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Ongeldige invoer." });
    }
    const transitous = createTransitousClientFromEnv();
    if (!transitous.enabled) return { alternatives: [] };
    const alternatives = await findConnectionAlternatives(transitous, parsed.data);
    return { alternatives };
  },
);

app.setErrorHandler((error, _request, reply) => {
  if (error instanceof NsApiError) {
    app.log.warn({ err: error }, "NS API error");
    return reply.code(error.status === 429 ? 429 : 502).send({
      error:
        error.status === 429
          ? "Even te druk bij de reisplanner. Probeer het zo opnieuw."
          : "De reisdienst gaf een fout. Probeer het opnieuw.",
      retryAfterSeconds: error.retryAfterSeconds,
    });
  }

  app.log.error(error);
  const message = error instanceof Error ? error.message : "Unknown error";
  const statusCode =
    typeof error === "object" &&
    error &&
    "statusCode" in error &&
    typeof (error as { statusCode?: unknown }).statusCode === "number"
      ? (error as { statusCode: number }).statusCode
      : 500;

  if (/could not resolve place/i.test(message)) {
    return reply.code(400).send({
      error:
        "We konden dit adres of station niet vinden. Probeer een andere schrijfwijze.",
    });
  }

  return reply
    .code(statusCode)
    .send({ error: "Er ging iets mis bij het plannen. Probeer het opnieuw." });
});


try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
