import path from "node:path";
import { z } from "zod";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { usageInputSchema, type AntigravityUsageInput } from "../shared/input.js";
import {
  errorText,
  extractPrefixArgs,
  findAgyBinary,
  findExecutableOnPath,
  hasAntigravityHome,
  launchCacheKey,
  readConfiguredAntigravityLaunch,
  resolveAntigravityHome,
  runAgyUsageJson,
  type CliEnvironment,
  type ExecRunner,
} from "./cli.js";
import { isRateLimitMessage, RateLimiter } from "./rate-limit.js";

const bucketSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  window: z.string(),
  remaining_fraction: z.number().min(0).max(1).nullish(),
  reset_time: z.string().nullish(),
  disabled: z.boolean().optional(),
});

const groupSchema = z.object({
  name: z.string(),
  buckets: z.array(bucketSchema),
});

const usageResponseSchema = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  command: z
    .object({
      name: z.literal("usage"),
      data: z.object({
        plan: z.string().optional(),
        tier: z.string().optional(),
        groups: z.array(groupSchema),
      }),
    })
    .optional(),
});

export function accountKeyForHome(antigravityHome: string): string {
  return hashAccountKey(path.resolve(antigravityHome));
}

function formatWindowLabel(name: string, window: string): string {
  const normalized = window.trim().toLowerCase();
  if (normalized === "5h") return "5h";
  if (normalized === "weekly") return "Weekly";
  if (normalized === "monthly") return "Monthly";
  return name.trim().replace(/(?:\s+Limit)?\s+Remaining$/i, "");
}

function shortWindow(window: string): string {
  const trimmed = window.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === "weekly") return "wk";
  if (normalized === "monthly") return "mo";
  return trimmed;
}

function windowDurationSeconds(window: string): number | undefined {
  switch (window.trim().toLowerCase()) {
    case "5h":
      return 5 * 3600;
    case "weekly":
      return 7 * 86400;
    case "monthly":
      return 30 * 86400;
    default:
      return undefined;
  }
}

// agy reports the Unix epoch as the reset time of a window nobody has used yet.
function normalizeResetTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return value;
}

function isApiKeySignIn(message: string): boolean {
  return /GEMINI_API_KEY|GOOGLE_API_KEY|api[ _-]?key/i.test(message);
}

function isSignedOutMessage(message: string): boolean {
  return /not (?:logged|signed) in|sign in|login required|unauthenticated|oauth/i.test(message);
}

function formatGroupLabel(name: string): string {
  return name
    .trim()
    .replace(/(?:^|\s+)models$/i, "")
    .trim();
}

function formatShortLabel(groupLabel: string, window: string): string {
  const period = shortWindow(window);
  return groupLabel ? `${groupLabel} ${period}` : period;
}

function isPrimaryGroup(groupName: string, index: number, totalGroups: number): boolean {
  if (totalGroups <= 1) return true;
  if (/gemini/i.test(groupName)) return true;
  return index === 0;
}

export function parseAgyUsageOutput(rawStdout: string, rawStderr: string = ""): UsageReport {
  let json: unknown;
  try {
    json = JSON.parse(rawStdout);
  } catch {
    const diagnostics = [rawStderr.trim(), rawStdout.trim()].filter(Boolean).join("\n");
    throw new Error(
      diagnostics
        ? `Antigravity CLI returned non-JSON usage output:\n${diagnostics}`
        : "Antigravity CLI returned non-JSON usage output.",
    );
  }

  const parsed = usageResponseSchema.safeParse(json);
  if (!parsed.success) {
    const diagnostics = [rawStderr.trim(), parsed.error.message].filter(Boolean).join("\n");
    throw new Error(`Antigravity CLI returned unexpected usage payload:\n${diagnostics}`);
  }
  const data = parsed.data;
  if (data.status !== "SUCCESS") {
    const message =
      data.error || data.response || rawStderr.trim() || `agy usage returned ${data.status}`;
    if (isApiKeySignIn(message)) {
      return unavailable({
        kind: "no_quota",
        detail:
          "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
      });
    }
    throw new Error(message);
  }

  if (!data.command) {
    throw new Error("Antigravity CLI did not return usage data.");
  }

  const groups = data.command.data.groups;
  const includeGroup = groups.length > 1;
  const windows: UsageWindow[] = groups.flatMap((group, groupIndex) => {
    const groupLabel = formatGroupLabel(group.name);
    const primary = isPrimaryGroup(group.name, groupIndex, groups.length);
    return group.buckets.flatMap((bucket) => {
      if (!bucket.disabled && bucket.remaining_fraction == null) return [];
      const usedPct = bucket.disabled
        ? null
        : Math.round(Math.min(100, Math.max(0, (1 - bucket.remaining_fraction!) * 100)) * 10) / 10;
      const normalizedWindow = bucket.window.trim().toLowerCase();
      const summary =
        !bucket.disabled && primary && (normalizedWindow === "5h" || normalizedWindow === "weekly");
      return [
        windowFromUsedPct({
          id: bucket.id,
          label: [
            groupLabel,
            formatWindowLabel(bucket.name, bucket.window),
            bucket.disabled ? "Disabled" : null,
          ]
            .filter(Boolean)
            .join(" · "),
          shortLabel: formatShortLabel(includeGroup ? groupLabel : "", bucket.window),
          summary,
          utilizationPct: usedPct,
          durationSeconds: windowDurationSeconds(bucket.window),
          resetsAt: bucket.disabled ? null : normalizeResetTime(bucket.reset_time),
          tone: usedPct === null ? "default" : toneFromUsedPct(usedPct),
        }),
      ];
    });
  });

  if (windows.length === 0) {
    return unavailable({
      kind: "no_quota",
      detail: "No usage quota reported by Antigravity CLI.",
    });
  }

  const planLabel = data.command.data.plan?.trim() || data.command.data.tier?.trim() || undefined;
  return {
    status: "available",
    ...(planLabel ? { planLabel } : {}),
    windows,
  };
}

export interface AntigravityUsageSourceDeps {
  runner?: ExecRunner;
  cliEnv?: CliEnvironment;
  now?: () => number;
  random?: () => number;
}

export class AntigravityUsageSource {
  private readonly launchEnvs = new Map<string, NodeJS.ProcessEnv>();
  private readonly inFlight = new Map<string, Promise<UsageReport>>();
  private readonly unsupportedSubcommandCache = new Set<string>();
  private readonly rateLimiter = new RateLimiter();
  private readonly deps: AntigravityUsageSourceDeps;

  constructor(deps: AntigravityUsageSourceDeps = {}) {
    this.deps = deps;
  }

  async discover(scope: UsageScope): Promise<UsageAccount[]> {
    if (scope.kind === "session" && scope.provider !== "antigravity") return [];

    if (scope.launch) {
      return [this.accountFromLaunch(scope.launch)];
    }

    const baseEnv = scope.kind === "session" ? scope.env : (this.deps.cliEnv?.env ?? process.env);

    const configured = readConfiguredAntigravityLaunch({ ...this.deps.cliEnv, env: baseEnv });
    if (configured?.disabled) return [];
    if (configured) {
      const mergedEnv: NodeJS.ProcessEnv = { ...baseEnv, ...configured.env };
      const antigravityHome = resolveAntigravityHome(mergedEnv, this.deps.cliEnv?.home);
      if (!hasAntigravityHome(antigravityHome, this.deps.cliEnv?.pathExists)) {
        return [];
      }
      const resolvedBinary = configured.command
        ? findExecutableOnPath(configured.command, { ...this.deps.cliEnv, env: mergedEnv })
        : findAgyBinary({ ...this.deps.cliEnv, env: mergedEnv });
      if (!resolvedBinary) return [];
      const prefixArgs = configured.prefixArgs ?? [];
      return [
        this.accountFromLaunch({
          command: resolvedBinary,
          args: [...prefixArgs, "acp"],
          env: toStringEnv(mergedEnv),
        }),
      ];
    }

    const antigravityHome = resolveAntigravityHome(baseEnv, this.deps.cliEnv?.home);
    if (!hasAntigravityHome(antigravityHome, this.deps.cliEnv?.pathExists)) {
      return [];
    }

    const binary = findAgyBinary({ ...this.deps.cliEnv, env: baseEnv });
    if (!binary) return [];

    const input: AntigravityUsageInput = {
      command: binary,
      prefixArgs: [],
      antigravityHome,
    };
    return [
      {
        key: accountKeyForHome(antigravityHome),
        harness: "Antigravity",
        provider: "antigravity",
        input,
      },
    ];
  }

  async fetch(rawInput: unknown): Promise<UsageReport> {
    const parsed = usageInputSchema.parse(rawInput);
    const accountKey = accountKeyForHome(parsed.antigravityHome);
    const now = this.deps.now ?? Date.now;

    const waitUntil = this.rateLimiter.activeUntil(accountKey, now());
    if (waitUntil !== null) {
      return {
        status: "error",
        error: "Antigravity quota endpoint rate-limited; backing off before retrying.",
        retryAt: new Date(waitUntil).toISOString(),
      };
    }

    const dedupeKey = JSON.stringify([parsed.command, parsed.prefixArgs, parsed.antigravityHome]);
    const existing = this.inFlight.get(dedupeKey);
    if (existing) return existing;

    const promise = this.runFetch(parsed, accountKey).finally(() => {
      if (this.inFlight.get(dedupeKey) === promise) {
        this.inFlight.delete(dedupeKey);
      }
    });
    this.inFlight.set(dedupeKey, promise);
    return promise;
  }

  private accountFromLaunch(launch: ProviderLaunch): UsageAccount {
    const antigravityHome = resolveAntigravityHome(launch.env, this.deps.cliEnv?.home);
    const key = accountKeyForHome(antigravityHome);
    const lKey = hashAccountKey(launchCacheKey(launch, antigravityHome));
    this.launchEnvs.set(lKey, launch.env);
    const input: AntigravityUsageInput = {
      command: launch.command,
      prefixArgs: extractPrefixArgs(launch.args),
      antigravityHome,
      launchKey: lKey,
    };
    return {
      key,
      harness: "Antigravity",
      provider: "antigravity",
      input,
    };
  }

  private async runFetch(
    parsed: AntigravityUsageInput,
    accountKey: string,
  ): Promise<UsageReport> {
    const now = this.deps.now ?? Date.now;
    const random = this.deps.random ?? Math.random;
    const baseEnv =
      (parsed.launchKey ? this.launchEnvs.get(parsed.launchKey) : undefined) ??
      this.deps.cliEnv?.env ??
      process.env;
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      ANTIGRAVITY_HOME: parsed.antigravityHome,
    };

    try {
      const { stdout, stderr } = await runAgyUsageJson({
        command: parsed.command,
        prefixArgs: parsed.prefixArgs,
        env,
        runner: this.deps.runner,
        now,
        unsupportedSubcommandCache: this.unsupportedSubcommandCache,
      });
      const report = parseAgyUsageOutput(stdout, stderr);
      if (report.status === "available") {
        this.rateLimiter.recordSuccess(accountKey);
      }
      return report;
    } catch (err) {
      const message = errorText(err);
      if (isRateLimitMessage(message)) {
        const until = this.rateLimiter.recordRateLimit(accountKey, now(), random);
        return {
          status: "error",
          error: "Antigravity quota check was rate-limited. Backing off before retrying.",
          retryAt: new Date(until).toISOString(),
        };
      }
      if (isApiKeySignIn(message)) {
        return unavailable({
          kind: "no_quota",
          detail:
            "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
        });
      }
      if (isSignedOutMessage(message)) {
        return {
          status: "error",
          error:
            "Antigravity CLI is not signed in. Start `agy` (or run `agy login`) on the daemon host to sign in.",
        };
      }
      throw new Error(
        "Antigravity usage command failed or timed out. Check that agy is installed and signed in.",
      );
    }
  }
}

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}
