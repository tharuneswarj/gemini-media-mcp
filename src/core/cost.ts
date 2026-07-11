import { PRICING, OMNI_ASSUMED_SECONDS, type ImageResolution, type VideoResolution } from "../constants.js";

// TEMPORARY until Task 4 (config.ts) exists — then switch to: import type { Config } from "../config.js";
type Config = { costConfirmThresholdUsd: number; inrRate: number | null };

export type CostInput =
  | { kind: "image"; model: string; resolution: ImageResolution | undefined; count?: number; batch?: boolean }
  | { kind: "video"; model: string; resolution: VideoResolution | undefined; durationSeconds?: number }
  | { kind: "music"; model: string }
  | { kind: "tts"; textChars: number };

function maxTierValue(tiers: Record<string, number>): number {
  return Math.max(...Object.values(tiers).filter((v): v is number => typeof v === "number"));
}

/** Clamp multipliers to non-negative — a negative count/duration must never produce a negative estimate. */
const pos = (x: number | undefined, fallback: number): number => Math.max(0, x ?? fallback);

/** Estimated USD cost. Unknown models estimate to 0 — we never block what we can't price. */
export function estimateCost(input: CostInput): number {
  switch (input.kind) {
    case "image": {
      const tiers = PRICING.image[input.model];
      if (!tiers) return 0;
      const unit = tiers[input.resolution ?? "1K"] ?? maxTierValue(tiers);
      const mult = input.batch ? PRICING.batchMultiplier : 1;
      return unit * pos(input.count, 1) * mult;
    }
    case "video": {
      const tiers = PRICING.videoPerSecond[input.model];
      if (!tiers) return 0;
      const perSec = tiers[input.resolution ?? "720p"] ?? maxTierValue(tiers);
      return perSec * pos(input.durationSeconds, OMNI_ASSUMED_SECONDS);
    }
    case "music":
      return PRICING.music[input.model] ?? 0;
    case "tts": {
      // Heuristic: ~15 chars/sec speech, ~25 audio tokens/sec, chars/4 text tokens.
      const chars = Math.max(0, input.textChars);
      const seconds = chars / 15;
      const audioTok = seconds * 25;
      const textTok = chars / 4;
      return (audioTok / 1e6) * PRICING.tts.audioOutPerMTok + (textTok / 1e6) * PRICING.tts.textInPerMTok;
    }
  }
}

export function checkBudget(
  estimateUsd: number,
  confirmCost: boolean,
  config: Pick<Config, "costConfirmThresholdUsd" | "inrRate">
): { ok: true } | { ok: false; message: string } {
  if (confirmCost || estimateUsd <= config.costConfirmThresholdUsd) return { ok: true };
  return {
    ok: false,
    message:
      `This call is estimated at ${formatCost(estimateUsd, config)}, above the ` +
      `${formatCost(config.costConfirmThresholdUsd, config)} confirmation threshold. ` +
      `Re-run with confirm_cost: true to proceed.`,
  };
}

export function fitCountToBudget(
  unitCostUsd: number,
  requestedCount: number,
  maxBudgetUsd: number
): { count: number; message?: string } {
  if (unitCostUsd <= 0) return { count: requestedCount };
  // Epsilon guards float division: 0.3 / 0.1 === 2.9999999999999996 would otherwise floor to 2.
  const affordable = Math.floor(maxBudgetUsd / unitCostUsd + 1e-9);
  if (affordable >= requestedCount) return { count: requestedCount };
  return {
    count: affordable,
    message:
      `max_budget $${maxBudgetUsd.toFixed(2)} covers ${affordable} of ${requestedCount} requested ` +
      `at $${unitCostUsd.toFixed(3)} each — trimmed to ${affordable}.`,
  };
}

export function formatCost(usd: number, config: Pick<Config, "inrRate">): string {
  const dollars = usd < 0.1 && usd > 0 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
  if (!config.inrRate) return dollars;
  return `${dollars} (~₹${(usd * config.inrRate).toFixed(2)})`;
}
