import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

export const USAGE_SUBCOMMAND_TIMEOUT_MS = 12_000;
export const PRINT_USAGE_TIMEOUT_MS = 18_000;
const MAX_BUFFER_BYTES = 1024 * 1024;

export interface CommandOutput {
  stdout: string;
  stderr: string;
}

export type ExecRunner = (
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<CommandOutput>;

export interface CliEnvironment {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  isExecutable?: (filePath: string) => boolean;
  pathExists?: (filePath: string) => boolean;
}

export function defaultIsExecutable(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    accessSync(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAntigravityHome(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHome: string = homedir(),
): string {
  const configured = env.ANTIGRAVITY_HOME?.trim();
  const baseHome = env.HOME?.trim() || env.USERPROFILE?.trim() || fallbackHome;
  if (!configured) return path.resolve(path.join(baseHome, ".gemini", "antigravity-cli"));
  if (configured === "~") return path.resolve(baseHome);
  if (configured.startsWith("~/") || configured.startsWith("~\\")) {
    return path.resolve(path.join(baseHome, configured.slice(2)));
  }
  return path.resolve(configured);
}

export function extractPrefixArgs(args: readonly string[]): string[] {
  const acpIndex = args.indexOf("acp");
  return acpIndex >= 0 ? args.slice(0, acpIndex) : [];
}

export function findAgyBinary(options: CliEnvironment = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? (env.HOME?.trim() || env.USERPROFILE?.trim() || homedir());
  const isExec = options.isExecutable ?? ((filePath) => defaultIsExecutable(filePath, platform));

  const candidates: string[] = [];
  const pathEnv = env.PATH ?? env.Path ?? "";
  const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"];

  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of names) {
      candidates.push(path.join(trimmed, name));
    }
  }

  if (platform !== "win32") {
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
  const text = errorText(err);
  return /unknown (?:sub)?command|usage of agy:|flag provided but not defined|unrecognized/i.test(text);
}

export function defaultExecRunner(): ExecRunner {
  return (command, args, options) => execCommand(command, args, options);
}

export interface RunUsageOptions {
  command: string;
  prefixArgs: readonly string[];
  env?: NodeJS.ProcessEnv;
  runner?: ExecRunner;
}

export async function runAgyUsageJson(options: RunUsageOptions): Promise<string> {
  const runner = options.runner ?? defaultExecRunner();
  const baseArgs = [...options.prefixArgs];

  try {
    const result = await runner(options.command, [...baseArgs, "usage", "--json"], {
      env: options.env,
      timeout: USAGE_SUBCOMMAND_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
    });
    if (result.stdout.trim()) return result.stdout;
  } catch (err) {
    if (!shouldFallbackToPrintUsage(err)) throw err;
  }

  const fallback = await runner(
    options.command,
    [...baseArgs, "-p", "/usage", "--output-format", "json"],
    {
      env: options.env,
      timeout: PRINT_USAGE_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
    },
  );
  return fallback.stdout;
}

export function launchCacheKey(launch: Pick<ProviderLaunch, "command" | "args">): string {
  return JSON.stringify([launch.command, extractPrefixArgs(launch.args)]);
}
