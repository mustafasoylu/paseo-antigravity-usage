import { z } from "zod";

export const usageInputSchema = z
  .object({
    command: z.string().min(1),
    prefixArgs: z.array(z.string()),
    antigravityHome: z.string().min(1),
    launchKey: z.string().min(1).optional(),
  })
  .strict();

export type AntigravityUsageInput = z.infer<typeof usageInputSchema>;
