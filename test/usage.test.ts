import { describe, expect, it, vi } from "vitest";
import { AntigravityUsageSource, parseAgyUsageOutput } from "../server/usage.js";
import { defaultExecRunner, TOTAL_FETCH_TIMEOUT_MS, type ExecRunner } from "../server/cli.js";

const SAMPLE_USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t78%\t2026-12-20T10:36:07Z",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.78,
              reset_time: "2026-12-20T10:36:07Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.14,
              reset_time: "2026-12-13T15:36:07Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.5,
              reset_time: "2026-12-20T10:44:36Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-13T15:44:36Z",
            },
          ],
        },
      ],
    },
  },
});

describe("parseAgyUsageOutput", () => {
  it("parses Gemini and partner groups with summary flags on Gemini 5h/weekly", () => {
    const report = parseAgyUsageOutput(SAMPLE_USAGE_JSON);
    expect(report.status).toBe("available");
    if (report.status !== "available") return;

    expect(report.windows).toHaveLength(4);
    expect(report.windows[0]).toMatchObject({
      id: "gemini-weekly",
      label: "Gemini · Weekly",
      shortLabel: "Gemini wk",
      summary: true,
      durationSeconds: 7 * 86400,
      resetsAt: "2026-12-20T10:36:07Z",
    });
    expect(report.windows[0]?.usedPct).toBeCloseTo(22, 5);

    expect(report.windows[1]).toMatchObject({
      id: "gemini-5h",
      label: "Gemini · 5h",
      shortLabel: "Gemini 5h",
      summary: true,
      durationSeconds: 5 * 3600,
    });
    expect(report.windows[1]?.usedPct).toBeCloseTo(86, 5);

    expect(report.windows[2]).toMatchObject({
      id: "3p-weekly",
      label: "Claude and GPT · Weekly",
      shortLabel: "Claude and GPT wk",
    });
    expect(report.windows[2]?.summary).toBeFalsy();
    expect(report.windows[3]).toMatchObject({
      id: "3p-5h",
      label: "Claude and GPT · 5h",
      shortLabel: "Claude and GPT 5h",
      usedPct: 100,
      remainingPct: 0,
    });
    expect(report.windows[3]?.summary).toBeFalsy();
  });

  it("normalizes Unix epoch reset_time to null and handles disabled buckets", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
                {
                  id: "gemini-disabled",
                  name: "Monthly Limit Remaining",
                  window: "monthly",
                  remaining_fraction: null,
                  reset_time: null,
                  disabled: true,
                },
              ],
            },
          ],
        },
      },
    });

    const report = parseAgyUsageOutput(raw);
    expect(report.status).toBe("available");
    if (report.status !== "available") return;
    expect(report.windows[0]?.resetsAt).toBeNull();
    expect(report.windows[1]).toMatchObject({
      id: "gemini-disabled",
      label: "Gemini · Monthly · Disabled",
      usedPct: null,
      resetsAt: null,
      tone: "default",
    });
    expect(report.windows[1]?.summary).toBeFalsy();
  });

  it("returns unavailable(no_quota) for API key sign-in", () => {
    const raw = JSON.stringify({
      status: "ERROR",
      error: "Quota is unavailable when authenticating with GEMINI_API_KEY",
    });
    const report = parseAgyUsageOutput(raw);
    expect(report).toEqual({
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail:
          "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
      },
    });
  });

  it("returns unavailable(no_quota) when no buckets are present", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: { name: "usage", data: { groups: [] } },
    });
    const report = parseAgyUsageOutput(raw);
    expect(report.status).toBe("unavailable");
  });
});

describe("AntigravityUsageSource", () => {
  it("discovers from scope.launch and extracts prefixArgs before acp", async () => {
    const source = new AntigravityUsageSource();
    const accounts = await source.discover({
      kind: "global",
      launch: {
        command: "/usr/local/bin/agy",
        args: ["--gemini-dir", "/tmp/.gemini", "acp"],
        env: { HOME: "/tmp/home" },
      },
    });

    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.provider).toBe("antigravity");
    expect(accounts[0]?.input).toMatchObject({
      command: "/usr/local/bin/agy",
      prefixArgs: ["--gemini-dir", "/tmp/.gemini"],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    });
  });

  it("keeps distinct launch environments for two homes sharing one binary", async () => {
    const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const runner: ExecRunner = async (_cmd, _args, opts) => {
      seenEnvs.push(opts.env);
      return { stdout: SAMPLE_USAGE_JSON, stderr: "" };
    };

    const source = new AntigravityUsageSource({ runner });
    const [first] = await source.discover({
      kind: "session",
      provider: "antigravity",
      env: { HOME: "/tmp/home-a", CUSTOM_TAG: "A" },
      launch: {
        command: "/usr/local/bin/agy",
        args: ["acp"],
        env: { HOME: "/tmp/home-a", CUSTOM_TAG: "A" },
      },
    });
    const [second] = await source.discover({
      kind: "session",
      provider: "antigravity",
      env: { HOME: "/tmp/home-b", CUSTOM_TAG: "B" },
      launch: {
        command: "/usr/local/bin/agy",
        args: ["acp"],
        env: { HOME: "/tmp/home-b", CUSTOM_TAG: "B" },
      },
    });

    expect(first?.key).not.toBe(second?.key);
    await source.fetch(first!.input);
    await source.fetch(second!.input);

    expect(seenEnvs[0]?.CUSTOM_TAG).toBe("A");
    expect(seenEnvs[0]?.ANTIGRAVITY_HOME).toBe("/tmp/home-a/.gemini/antigravity-cli");
    expect(seenEnvs[1]?.CUSTOM_TAG).toBe("B");
    expect(seenEnvs[1]?.ANTIGRAVITY_HOME).toBe("/tmp/home-b/.gemini/antigravity-cli");
  });

  it("applies saved antigravityHome when fetching a serialized input on a fresh instance", async () => {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const runner: ExecRunner = async (_cmd, _args, opts) => {
      seenEnv = opts.env;
      return { stdout: SAMPLE_USAGE_JSON, stderr: "" };
    };

    const beforeReload = new AntigravityUsageSource();
    const [account] = await beforeReload.discover({
      kind: "session",
      provider: "antigravity",
      env: { ANTIGRAVITY_HOME: "/tmp/custom-agy-home" },
      launch: {
        command: "/usr/local/bin/agy",
        args: ["acp"],
        env: { ANTIGRAVITY_HOME: "/tmp/custom-agy-home" },
      },
    });

    const serialized = JSON.parse(JSON.stringify(account!.input));
    const afterReload = new AntigravityUsageSource({
      runner,
      cliEnv: { env: { HOME: "/tmp/daemon-home" } },
    });
    const report = await afterReload.fetch(serialized);
    expect(report.status).toBe("available");
    expect(seenEnv?.ANTIGRAVITY_HOME).toBe("/tmp/custom-agy-home");
  });

  it("honors custom command and env in Paseo config.json on global discovery", async () => {
    const source = new AntigravityUsageSource({
      cliEnv: {
        env: { HOME: "/tmp/user", PASEO_HOME: "/tmp/paseo" },
        home: "/tmp/user",
        platform: "darwin",
        readFile: (p) => {
          if (p === "/tmp/paseo/config.json") {
            return JSON.stringify({
              agents: {
                providers: {
                  antigravity: {
                    command: ["/opt/custom/agy", "--gemini-dir", "/tmp/g", "acp"],
                    env: { ANTIGRAVITY_HOME: "/tmp/custom-home" },
                  },
                },
              },
            });
          }
          throw new Error("ENOENT");
        },
        pathExists: (p) => p === "/tmp/custom-home",
        isExecutable: (p) => p === "/opt/custom/agy",
      },
    });

    const accounts = await source.discover({ kind: "global" });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.input).toMatchObject({
      command: "/opt/custom/agy",
      prefixArgs: ["--gemini-dir", "/tmp/g"],
      antigravityHome: "/tmp/custom-home",
    });
  });

  it("returns no accounts on global discovery when Paseo config disables antigravity", async () => {
    const source = new AntigravityUsageSource({
      cliEnv: {
        env: { HOME: "/tmp/user", PASEO_HOME: "/tmp/paseo", PATH: "/tmp/bin" },
        home: "/tmp/user",
        platform: "darwin",
        readFile: () =>
          JSON.stringify({ agents: { providers: { antigravity: { enabled: false } } } }),
        pathExists: () => true,
        isExecutable: () => true,
      },
    });

    expect(await source.discover({ kind: "global" })).toEqual([]);
  });

  it("falls back to binary discovery on global scope when scope.launch is absent", async () => {
    const source = new AntigravityUsageSource({
      cliEnv: {
        env: { HOME: "/tmp/user", PATH: "/tmp/bin" },
        home: "/tmp/user",
        platform: "darwin",
        readFile: () => {
          throw new Error("ENOENT");
        },
        pathExists: (p) => p === "/tmp/user/.gemini/antigravity-cli",
        isExecutable: (p) => p === "/tmp/bin/agy",
      },
    });

    const accounts = await source.discover({ kind: "global" });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.input).toEqual({
      command: "/tmp/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/user/.gemini/antigravity-cli",
    });
  });

  it("returns no accounts for non-antigravity session scopes", async () => {
    const source = new AntigravityUsageSource();
    const accounts = await source.discover({
      kind: "session",
      provider: "claude",
      env: {},
    });
    expect(accounts).toEqual([]);
  });

  it("shares one deadline across primary and fallback and caches unsupported subcommand", async () => {
    let clock = 1_700_000_000_000;
    const calls: Array<{ args: string[]; timeout: number }> = [];
    const runner: ExecRunner = async (_cmd, args, opts) => {
      calls.push({ args, timeout: opts.timeout });
      if (args.includes("usage")) {
        clock += 7_000;
        throw Object.assign(new Error('unknown command "usage"'), {
          stderr: 'Usage of agy:\n  unknown command "usage"',
        });
      }
      return { stdout: SAMPLE_USAGE_JSON, stderr: "" };
    };

    const source = new AntigravityUsageSource({ runner, now: () => clock });
    const input = {
      command: "/usr/local/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    };

    const first = await source.fetch(input);
    expect(first.status).toBe("available");
    expect(calls[0]?.args).toEqual(["usage", "--json"]);
    expect(calls[0]?.timeout).toBeLessThanOrEqual(8_000);
    expect(calls[1]?.args).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(calls[1]?.timeout).toBe(TOTAL_FETCH_TIMEOUT_MS - 7_000);

    // Second fetch skips straight to -p /usage because the binary was cached as unsupported
    const second = await source.fetch(input);
    expect(second.status).toBe("available");
    expect(calls).toHaveLength(3);
    expect(calls[2]?.args).toEqual(["-p", "/usage", "--output-format", "json"]);
    expect(calls[2]?.timeout).toBe(TOTAL_FETCH_TIMEOUT_MS);
  });

  it("classifies 429 on stderr with empty stdout and exit 0 without running fallback", async () => {
    const now = 1_700_000_000_000;
    const runner = vi.fn<ExecRunner>(async () => ({
      stdout: "",
      stderr: "HTTP 429 RESOURCE_EXHAUSTED: quota check rate limited",
    }));

    const source = new AntigravityUsageSource({
      runner,
      now: () => now,
      random: () => 0,
    });
    const report = await source.fetch({
      command: "/usr/local/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    });

    expect(runner).toHaveBeenCalledTimes(1);
    expect(report.status).toBe("error");
    if (report.status !== "error") return;
    expect(report.retryAt).toBe(new Date(now + 5 * 60_000).toISOString());
  });

  it("classifies 429 on fallback stderr when fallback stdout is non-JSON", async () => {
    const now = 1_700_000_000_000;
    const runner = vi.fn<ExecRunner>(async (_cmd, args) => {
      if (args.includes("usage")) {
        throw Object.assign(new Error('unknown command "usage"'), {
          stderr: 'unknown command "usage"',
        });
      }
      return { stdout: "error", stderr: "429 Too Many Requests" };
    });

    const source = new AntigravityUsageSource({
      runner,
      now: () => now,
      random: () => 0,
    });
    const report = await source.fetch({
      command: "/usr/local/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    });

    expect(runner).toHaveBeenCalledTimes(2);
    expect(report.status).toBe("error");
    if (report.status !== "error") return;
    expect(report.retryAt).toBe(new Date(now + 5 * 60_000).toISOString());
  });

  it("deduplicates concurrent in-flight fetches for the same account", async () => {
    let resolveRun!: (value: { stdout: string; stderr: string }) => void;
    const runner = vi.fn<ExecRunner>(
      () =>
        new Promise((resolve) => {
          resolveRun = resolve;
        }),
    );

    const source = new AntigravityUsageSource({ runner });
    const input = {
      command: "/usr/local/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    };

    const p1 = source.fetch(input);
    const p2 = source.fetch(input);
    expect(runner).toHaveBeenCalledTimes(1);

    resolveRun({ stdout: SAMPLE_USAGE_JSON, stderr: "" });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe("available");
    expect(r2.status).toBe("available");
  });

  it("backs off with retryAt on 429 rate-limit errors and clears after expiry + success", async () => {
    let currentTime = 1_700_000_000_000;
    let shouldFail = true;
    const runner = vi.fn<ExecRunner>(async () => {
      if (shouldFail) {
        throw new Error("HTTP 429 RESOURCE_EXHAUSTED");
      }
      return { stdout: SAMPLE_USAGE_JSON, stderr: "" };
    });

    const source = new AntigravityUsageSource({
      runner,
      now: () => currentTime,
      random: () => 0,
    });
    const input = {
      command: "/usr/local/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    };

    const first = await source.fetch(input);
    expect(first.status).toBe("error");
    if (first.status !== "error") return;
    expect(first.retryAt).toBe(new Date(currentTime + 5 * 60_000).toISOString());
    expect(runner).toHaveBeenCalledTimes(1);

    const duringWait = await source.fetch(input);
    expect(duringWait.status).toBe("error");
    expect(runner).toHaveBeenCalledTimes(1);

    currentTime += 5 * 60_000 + 1;
    shouldFail = false;
    const recovered = await source.fetch(input);
    expect(recovered.status).toBe("available");
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("does not fall back or cache unsupported when exit-0 empty stdout has unrecognized-session stderr", async () => {
    const runner = vi.fn<ExecRunner>(async () => ({
      stdout: "",
      stderr: "Unrecognized login session. Please sign in.",
    }));

    const source = new AntigravityUsageSource({ runner });
    const input = {
      command: "/usr/local/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    };

    const first = await source.fetch(input);
    expect(first.status).toBe("error");
    if (first.status === "error") {
      expect(first.error).toContain("not signed in");
    }
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner.mock.calls[0]?.[1]).toEqual(["usage", "--json"]);

    // Subsequent fetch still tries usage --json first (not poisoned as unsupported)
    await source.fetch(input);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1]?.[1]).toEqual(["usage", "--json"]);
  });

  it("preserves stderr 429 when stdout is valid JSON failing schema validation", async () => {
    const now = 1_700_000_000_000;
    const runner = vi.fn<ExecRunner>(async () => ({
      stdout: "{}",
      stderr: "429 Too Many Requests",
    }));

    const source = new AntigravityUsageSource({
      runner,
      now: () => now,
      random: () => 0,
    });
    const report = await source.fetch({
      command: "/usr/local/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    });

    expect(report.status).toBe("error");
    if (report.status !== "error") return;
    expect(report.retryAt).toBe(new Date(now + 5 * 60_000).toISOString());
  });

  it("discovers custom binary from Paseo config.json on session scope without scope.launch", async () => {
    const source = new AntigravityUsageSource({
      cliEnv: {
        env: { HOME: "/tmp/user", PASEO_HOME: "/tmp/paseo" },
        home: "/tmp/user",
        platform: "darwin",
        readFile: (p) => {
          if (p === "/tmp/paseo/config.json") {
            return JSON.stringify({
              agents: {
                providers: {
                  antigravity: {
                    command: ["/opt/custom/agy", "acp"],
                  },
                },
              },
            });
          }
          throw new Error("ENOENT");
        },
        pathExists: (p) => p === "/tmp/user/.gemini/antigravity-cli",
        isExecutable: (p) => p === "/opt/custom/agy",
      },
    });

    const accounts = await source.discover({
      kind: "session",
      provider: "antigravity",
      env: { HOME: "/tmp/user", PASEO_HOME: "/tmp/paseo" },
    });
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.input).toMatchObject({
      command: "/opt/custom/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/user/.gemini/antigravity-cli",
    });
  });

  it.skipIf(process.platform === "win32")(
    "force-kills a SIGTERM-ignoring subprocess and its descendant at timeout",
    async () => {
    const runner = defaultExecRunner();
    const start = Date.now();
    const wrapperScript = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\"], { stdio: ['ignore', 'inherit', 'inherit'] });",
      "process.stdout.write(String(child.pid) + '\\n');",
      "process.exit(0);",
    ].join(" ");

    let caught: unknown;
    try {
      await runner(process.execPath, ["-e", wrapperScript], {
        timeout: 250,
        maxBuffer: 64 * 1024,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/timed out/i);
    expect(Date.now() - start).toBeLessThan(2_000);

    const stdout = String((caught as { stdout?: unknown }).stdout ?? "").trim();
    const descendantPid = Number.parseInt(stdout, 10);
    expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);

    let alive = true;
    try {
      const deadline = Date.now() + 500;
      while (Date.now() < deadline) {
        try {
          process.kill(descendantPid, 0);
          await new Promise((r) => setTimeout(r, 20));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") {
            alive = false;
            break;
          }
          throw err;
        }
      }
      expect(alive).toBe(false);
    } finally {
      if (alive) {
        try {
          process.kill(descendantPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    }
  });

  it("rejects immediately without spawning or unhandled error when signal is pre-aborted", async () => {
    const runner = defaultExecRunner();
    const controller = new AbortController();
    controller.abort();

    let caught: unknown;
    try {
      await runner("/nonexistent/agy-binary-for-abort-test", ["usage", "--json"], {
        timeout: 1_000,
        maxBuffer: 64 * 1024,
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: unknown }).code).toBe("ABORT_ERR");
  });

  it("does not fall back or poison unsupportedSubcommandCache when primary times out with unrecognized output", async () => {
    const runner = vi.fn<ExecRunner>(async () => {
      throw Object.assign(new Error("Antigravity usage command timed out after 8000ms."), {
        code: "ETIMEDOUT",
        killed: true,
        stderr: "unrecognized partial output",
      });
    });

    const source = new AntigravityUsageSource({ runner });
    const input = {
      command: "/usr/local/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    };

    await expect(source.fetch(input)).rejects.toThrow(/timed out/i);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner.mock.calls[0]?.[1]).toEqual(["usage", "--json"]);

    await expect(source.fetch(input)).rejects.toThrow(/timed out/i);
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1]?.[1]).toEqual(["usage", "--json"]);
  });
});
