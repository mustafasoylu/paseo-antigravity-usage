import type { PluginServerContext } from "@getpaseo/plugin/server";
import { usageInputSchema } from "./shared/input.js";
import { AntigravityUsageSource } from "./server/usage.js";

const ANTIGRAVITY_USAGE_CACHE_TTL_MS = 20 * 60_000;

export default function contribute(server: PluginServerContext) {
  const source = new AntigravityUsageSource();
  server.registerUsageSource({
    id: "antigravity-usage",
    label: "Antigravity (Auto)",
    icon: "icon.svg",
    // Paseo 0.21.1 rejects singular `provider: "antigravity"` when the provider is registered
    // outside this plugin ("references a provider outside plugin antigravity-usage"). Keep plural
    // `providers` for visibility hints and read custom provider config from Paseo's config.json.
    providers: ["antigravity"],
    refresh: "automatic",
    cacheTtlMs: ANTIGRAVITY_USAGE_CACHE_TTL_MS,
    input: usageInputSchema,
    discover: (scope) => source.discover(scope),
    fetch: (input) => source.fetch(input),
  });
  return () => {};
}
