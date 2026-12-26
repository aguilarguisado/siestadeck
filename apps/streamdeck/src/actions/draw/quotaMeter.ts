import { type AccountTag, type MeterWindow, renderLoginRequired, renderQuotaMeter, renderSiestaTile } from "../../render/svg.js";
import type { QuotaSnapshot, QuotaWindowSnapshot } from "@siesta/core";

export const SIESTA_PHRASES = ["siesta", "descansa", "suficiente", "disfruta"] as const;

export type QuotaMeterDrawInput = {
  snap: QuotaSnapshot | null;
  window?: MeterWindow;
  /** Set on a key showing one account in particular, so the tile says whose it is. */
  account?: AccountTag;
  now?: number;
  /** Index into SIESTA_PHRASES; advanced by the action while in siesta state. */
  phraseIndex?: number;
  /** Persiana descent progress (0..1); looped 0→1→0 by the action while in siesta. */
  descentProgress?: number;
};

export type QuotaMeterDrawResult = {
  svg: string;
  cooldownSeconds: number;
  resetsInSeconds: number;
  /** True when utilization ≥ 1; the action drives the persiana loop tick. */
  isSiesta: boolean;
};

/** The reading for `window`, or null when there isn't one. */
export function windowOf(snap: QuotaSnapshot | null | undefined, window: MeterWindow): QuotaWindowSnapshot | null {
  if (snap == null) return null;
  switch (window) {
    case "5h":
      return snap.fiveHour;
    case "7d":
      return snap.sevenDay;
    case "fable":
      return snap.perModel.fable ?? null;
  }
}

/**
 * Pure rendering input → output. The action class wraps this with setImage
 * and timers; we test this wrapper-less core directly.
 */
export function drawQuotaMeter({ snap, window, account, now, phraseIndex, descentProgress }: QuotaMeterDrawInput): QuotaMeterDrawResult {
  const win: MeterWindow = window ?? "5h";
  const data = windowOf(snap, win);
  const nowMs = now ?? Date.now();
  const cooldownSeconds = snap?.cooldownUntil
    ? Math.max(0, Math.ceil((snap.cooldownUntil.getTime() - nowMs) / 1000))
    : 0;
  const resetsInSeconds = data?.resetsAt
    ? Math.max(0, Math.floor((data.resetsAt.getTime() - nowMs) / 1000))
    : 0;
  const utilization = data?.utilization ?? null;
  const isSiesta = utilization != null && utilization >= 1;

  // Login lost (401/403 → failed refresh → 30-min auth backoff): show a distinct
  // "sign in" tile instead of the WAIT badge, and return cooldownSeconds 0 so the
  // action skips the 1s countdown tick — there's nothing to count down.
  if (snap?.cooldownReason === "auth" && cooldownSeconds > 0) {
    const svg = renderLoginRequired({ window: win, label: win.toUpperCase(), account });
    return { svg, cooldownSeconds: 0, resetsInSeconds, isSiesta: false };
  }

  const svg = isSiesta
    ? renderSiestaTile({
        window: win,
        phrase: SIESTA_PHRASES[((phraseIndex ?? 0) % SIESTA_PHRASES.length + SIESTA_PHRASES.length) % SIESTA_PHRASES.length],
        resetsInSeconds: resetsInSeconds > 0 ? resetsInSeconds : null,
        descentProgress,
        account,
      })
    : renderQuotaMeter({
        utilization,
        window: win,
        label: win.toUpperCase(),
        cooldownSeconds,
        resetsInSeconds: resetsInSeconds > 0 ? resetsInSeconds : null,
        account,
      });
  return { svg, cooldownSeconds, resetsInSeconds, isSiesta };
}
