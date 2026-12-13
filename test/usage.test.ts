import { describe, expect, it, vi } from "vitest";
import { AntigravityUsageSource, parseAgyUsageOutput } from "../server/usage.js";
import type { ExecRunner } from "../server/cli.js";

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

  it("falls back to binary discovery on global scope when scope.launch is absent", async () => {
    const source = new AntigravityUsageSource({
      cliEnv: {
        env: { HOME: "/tmp/user", PATH: "/tmp/bin" },
        home: "/tmp/user",
        platform: "darwin",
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

  it("falls back to -p /usage when agy usage --json is unsupported", async () => {
    const calls: string[][] = [];
    const runner: ExecRunner = async (_cmd, args) => {
      calls.push(args);
      if (args.includes("usage")) {
        throw Object.assign(new Error("unknown command \"usage\""), {
          stderr: "Usage of agy:\n  unknown command \"usage\"",
        });
      }
      return { stdout: SAMPLE_USAGE_JSON, stderr: "" };
    };

    const source = new AntigravityUsageSource({ runner });
    const report = await source.fetch({
      command: "/usr/local/bin/agy",
      prefixArgs: [],
      antigravityHome: "/tmp/home/.gemini/antigravity-cli",
    });

    expect(report.status).toBe("available");
    expect(calls).toEqual([
      ["usage", "--json"],
      ["-p", "/usage", "--output-format", "json"],
    ]);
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

    // During cooldown, runner is not called again
    const duringWait = await source.fetch(input);
    expect(duringWait.status).toBe("error");
    expect(runner).toHaveBeenCalledTimes(1);

    // After cooldown expires, succeeds and decays strike
    currentTime += 5 * 60_000 + 1;
    shouldFail = false;
    const recovered = await source.fetch(input);
    expect(recovered.status).toBe("available");
    expect(runner).toHaveBeenCalledTimes(2);
  });
});
