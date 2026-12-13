import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { isRateLimitMessage } from "./rate-limit.js";

export const TOTAL_FETCH_TIMEOUT_MS = 18_000;
export const PRIMARY_SUBCOMMAND_TIMEOUT_MS = 8_000;
export const MIN_FALLBACK_TIMEOUT_MS = 1_500;
const MAX_BUFFER_BYTES = 1024 * 1024;

export interface CommandOutput {
  stdout: string;
  stderr: string;
}

export type ExecRunner = (
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; signal?: AbortSignal },
) => Promise<CommandOutput>;

export interface CliEnvironment {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  isExecutable?: (filePath: string) => boolean;
  pathExists?: (filePath: string) => boolean;
  readFile?: (filePath: string) => string;
}

export interface ConfiguredAntigravityLaunch {
  disabled?: boolean;
  command?: string;
  prefixArgs?: string[];
  env?: Record<string, string>;
}

export function defaultIsExecutable(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    accessSync(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function expandHomePath(rawPath: string, baseHome: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return path.resolve(baseHome);
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.resolve(path.join(baseHome, trimmed.slice(2)));
  }
  return path.resolve(trimmed);
}

export function resolveAntigravityHome(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = homedir(),
): string {
  const configured = env.ANTIGRAVITY_HOME?.trim();
  const baseHome = env.HOME?.trim() || env.USERPROFILE?.trim() || fallbackHome;
  if (!configured) return path.resolve(path.join(baseHome, ".gemini", "antigravity-cli"));
  return expandHomePath(configured, baseHome);
}

export function resolvePaseoHome(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = homedir(),
): string {
  const configured = env.PASEO_HOME?.trim();
  const baseHome = env.HOME?.trim() || env.USERPROFILE?.trim() || fallbackHome;
  if (!configured) return path.resolve(path.join(baseHome, ".paseo"));
  return expandHomePath(configured, baseHome);
}

export function extractPrefixArgs(args: readonly string[]): string[] {
  const acpIndex = args.indexOf("acp");
  return acpIndex >= 0 ? args.slice(0, acpIndex) : [];
}

export function findExecutableOnPath(
  binaryName: string,
  options: CliEnvironment = {},
): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? (env.HOME?.trim() || env.USERPROFILE?.trim() || homedir());
  const isExec = options.isExecutable ?? ((filePath) => defaultIsExecutable(filePath, platform));

  const trimmed = binaryName.trim();
  if (!trimmed) return null;

  if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.startsWith("~")) {
    const resolved = expandHomePath(trimmed, home);
    return isExec(resolved) ? resolved : null;
  }

  const candidates: string[] = [];
  const pathEnv = env.PATH ?? env.Path ?? "";
  const names =
    platform === "win32" && !/\.(?:exe|cmd|bat)$/i.test(trimmed)
      ? [`${trimmed}.exe`, `${trimmed}.cmd`, `${trimmed}.bat`, trimmed]
      : [trimmed];

  for (const dir of pathEnv.split(path.delimiter)) {
    const entry = dir.trim();
    if (!entry) continue;
    for (const name of names) {
      candidates.push(path.join(entry, name));
    }
  }

  if (platform !== "win32" && trimmed === "agy") {
    candidates.push(
      path.join(home, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    );
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (isExec(normalized)) return normalized;
  }
  return null;
}

export function findAgyBinary(options: CliEnvironment = {}): string | null {
  return findExecutableOnPath("agy", options);
}

export function readConfiguredAntigravityLaunch(
  options: CliEnvironment = {},
): ConfiguredAntigravityLaunch | null {
  const env = options.env ?? process.env;
  const home = options.home ?? (env.HOME?.trim() || env.USERPROFILE?.trim() || homedir());
  const readFile = options.readFile ?? ((filePath: string) => readFileSync(filePath, "utf8"));
  const configPath = path.join(resolvePaseoHome(env, home), "config.json");

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(configPath));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const agents = (parsed as Record<string, unknown>).agents;
  if (!agents || typeof agents !== "object" || Array.isArray(agents)) return null;
  const providers = (agents as Record<string, unknown>).providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return null;
  const entry = (providers as Record<string, unknown>).antigravity;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;

  const providerConfig = entry as Record<string, unknown>;
  if (providerConfig.enabled === false) {
    return { disabled: true };
  }

  const result: ConfiguredAntigravityLaunch = {};
  if (typeof providerConfig.command === "string" && providerConfig.command.trim()) {
    result.command = providerConfig.command.trim();
    result.prefixArgs = [];
  } else if (
    Array.isArray(providerConfig.command) &&
    providerConfig.command.length > 0 &&
    providerConfig.command.every((part): part is string => typeof part === "string")
  ) {
    const [cmd, ...rest] = providerConfig.command;
    if (cmd && cmd.trim()) {
      result.command = cmd.trim();
      result.prefixArgs = extractPrefixArgs(rest);
    }
  }

  if (
    providerConfig.env &&
    typeof providerConfig.env === "object" &&
    !Array.isArray(providerConfig.env)
  ) {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(providerConfig.env as Record<string, unknown>)) {
      if (typeof v === "string") cleanEnv[k] = v;
    }
    if (Object.keys(cleanEnv).length > 0) result.env = cleanEnv;
  }

  return result.command || result.env ? result : null;
}

export function hasAntigravityHome(
  antigravityHome: string,
  pathExists: (filePath: string) => boolean = existsSync,
): boolean {
  return pathExists(antigravityHome);
}

export function errorText(err: unknown): string {
  if (!err || typeof err !== "object") return String(err ?? "");
  const record = err as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ["message", "stderr", "stdout"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) parts.push(value.trim());
  }
  return parts.join("\n") || String(err);
}

export function shouldFallbackToPrintUsage(err: unknown): boolean {
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    if (record.killed === true) return false;
    if (typeof record.signal === "string" && record.signal.length > 0) return false;
    const code = record.code;
    if (
      code === "ETIMEDOUT" ||
      code === "ABORT_ERR" ||
      code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
      code === "ENOENT" ||
      code === "EACCES"
    ) {
      return false;
    }
  }
  const text = errorText(err);
  if (isRateLimitMessage(text)) return false;
  return /unknown (?:sub)?command|usage of agy:|flag provided but not defined|unrecognized/i.test(
    text,
  );
}

function killChildTree(
  child: ReturnType<typeof spawnProcess>,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== "win32") {
    if (typeof child.pid === "number" && child.pid > 0) {
      try {
        process.kill(-child.pid, "SIGKILL");
        return;
      } catch {
        // Fall through to direct child kill if group signal fails.
      }
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    return;
  }
  void terminateProcess(child, "SIGKILL").catch(() => {});
}

export function defaultExecRunner(): ExecRunner {
  return (command, args, options) =>
    new Promise<CommandOutput>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(
          Object.assign(new Error("Antigravity usage command aborted."), {
            code: "ABORT_ERR",
            stdout: "",
            stderr: "",
          }),
        );
        return;
      }

      const child = spawnProcess(command, args, {
        env: options.env,
        stdio: "pipe",
        detached: process.platform !== "win32",
      });
      child.stdin?.end();

      let settled = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];

      const stdoutText = () => Buffer.concat(stdoutChunks).toString("utf8");
      const stderrText = () => Buffer.concat(stderrChunks).toString("utf8");

      const cleanup = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
      };

      const failAndKill = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        Object.assign(err, { stdout: stdoutText(), stderr: stderrText() });
        killChildTree(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref?.();
        reject(err);
      };

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        const wrapped = Object.assign(err, { stdout: stdoutText(), stderr: stderrText() });
        reject(wrapped);
      });

      const onAbort = () => {
        failAndKill(
          Object.assign(new Error("Antigravity usage command aborted."), { code: "ABORT_ERR" }),
        );
      };

      const timer = setTimeout(() => {
        failAndKill(
          Object.assign(new Error(`Antigravity usage command timed out after ${options.timeout}ms.`), {
            code: "ETIMEDOUT",
            killed: true,
          }),
        );
      }, Math.max(1, options.timeout));

      options.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout?.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        stdoutBytes += buf.length;
        if (stdoutBytes > options.maxBuffer) {
          failAndKill(
            Object.assign(new Error("Antigravity usage stdout exceeded maxBuffer."), {
              code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            }),
          );
          return;
        }
        stdoutChunks.push(buf);
      });

      child.stderr?.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        stderrBytes += buf.length;
        if (stderrBytes > options.maxBuffer) {
          failAndKill(
            Object.assign(new Error("Antigravity usage stderr exceeded maxBuffer."), {
              code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            }),
          );
          return;
        }
        stderrChunks.push(buf);
      });

      child.once("close", (code, signal) => {
        if (settled) return;
        settled = true;
        cleanup();
        const stdout = stdoutText();
        const stderr = stderrText();
        if (code === 0 && signal === null) {
          resolve({ stdout, stderr });
          return;
        }
        const err = Object.assign(
          new Error(
            stderr.trim() ||
              `Antigravity usage command exited with ${signal ? `signal ${signal}` : `code ${code}`}.`,
          ),
          { code, signal, stdout, stderr },
        );
        reject(err);
      });
    });
}

async function runWithHardTimeout(
  runner: ExecRunner,
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
): Promise<CommandOutput> {
  const controller = new AbortController();
  const timeoutMs = Math.max(1, options.timeout);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(
        Object.assign(new Error(`Antigravity usage command timed out after ${timeoutMs}ms.`), {
          code: "ETIMEDOUT",
          killed: true,
        }),
      );
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      runner(command, args, { ...options, timeout: timeoutMs, signal: controller.signal }),
      timeoutPromise,
    ]);
  } catch (err) {
    if (
      timedOut &&
      err &&
      typeof err === "object" &&
      (err as Record<string, unknown>).code === "ABORT_ERR"
    ) {
      const record = err as Record<string, unknown>;
      throw Object.assign(
        new Error(`Antigravity usage command timed out after ${timeoutMs}ms.`),
        {
          code: "ETIMEDOUT",
          killed: true,
          stdout: typeof record.stdout === "string" ? record.stdout : "",
          stderr: typeof record.stderr === "string" ? record.stderr : "",
        },
      );
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface RunUsageOptions {
  command: string;
  prefixArgs: readonly string[];
  env?: NodeJS.ProcessEnv;
  runner?: ExecRunner;
  now?: () => number;
  unsupportedSubcommandCache?: Set<string>;
}

function emptyOutputError(stderr: string): Error {
  const detail = stderr.trim();
  return new Error(detail ? detail : "Antigravity CLI returned empty usage output.");
}

export async function runAgyUsageJson(options: RunUsageOptions): Promise<CommandOutput> {
  const runner = options.runner ?? defaultExecRunner();
  const now = options.now ?? Date.now;
  const baseArgs = [...options.prefixArgs];
  const cacheKey = JSON.stringify([options.command, baseArgs]);
  const deadline = now() + TOTAL_FETCH_TIMEOUT_MS;

  if (!options.unsupportedSubcommandCache?.has(cacheKey)) {
    const primaryTimeout = Math.min(PRIMARY_SUBCOMMAND_TIMEOUT_MS, Math.max(1_000, deadline - now()));
    let primaryResult: CommandOutput | null = null;
    try {
      primaryResult = await runWithHardTimeout(
        runner,
        options.command,
        [...baseArgs, "usage", "--json"],
        {
          env: options.env,
          timeout: primaryTimeout,
          maxBuffer: MAX_BUFFER_BYTES,
        },
      );
    } catch (err) {
      if (!shouldFallbackToPrintUsage(err)) throw err;
      options.unsupportedSubcommandCache?.add(cacheKey);
    }
    if (primaryResult !== null) {
      if (!primaryResult.stdout.trim()) {
        throw emptyOutputError(primaryResult.stderr);
      }
      return primaryResult;
    }
  }

  const remainingMs = deadline - now();
  if (remainingMs < MIN_FALLBACK_TIMEOUT_MS) {
    throw new Error("Antigravity usage command timed out before fallback could run.");
  }

  const fallback = await runWithHardTimeout(
    runner,
    options.command,
    [...baseArgs, "-p", "/usage", "--output-format", "json"],
    {
      env: options.env,
      timeout: remainingMs,
      maxBuffer: MAX_BUFFER_BYTES,
    },
  );
  if (!fallback.stdout.trim()) {
    throw emptyOutputError(fallback.stderr);
  }
  return fallback;
}

export function launchCacheKey(
  launch: Pick<ProviderLaunch, "command" | "args">,
  antigravityHome: string,
): string {
  return JSON.stringify([launch.command, extractPrefixArgs(launch.args), path.resolve(antigravityHome)]);
}
