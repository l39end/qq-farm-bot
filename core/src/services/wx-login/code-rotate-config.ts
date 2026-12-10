import type { WxCodeRotateConfig } from '../../types/config';
export {};

const MINUTE_MS = 60_000;
const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 1440;

const DEFAULT_WX_CODE_ROTATE: WxCodeRotateConfig = {
  enabled: false,
  minIntervalMinutes: 55,
  maxIntervalMinutes: 65,
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

/**
 * 定时换码的间隔是区间而不是固定值：每轮在 [min, max] 分钟内重新随机，
 * 避免所有账号在同一分钟重启，也避免固定节奏带来的可预测性。
 */
function normalizeWxCodeRotate(input: unknown): WxCodeRotateConfig {
  const src = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_WX_CODE_ROTATE.enabled;
  const minIntervalMinutes = clampInt(
    src.minIntervalMinutes,
    MIN_INTERVAL_MINUTES,
    MAX_INTERVAL_MINUTES,
    DEFAULT_WX_CODE_ROTATE.minIntervalMinutes,
  );
  const maxIntervalMinutes = clampInt(
    src.maxIntervalMinutes,
    MIN_INTERVAL_MINUTES,
    MAX_INTERVAL_MINUTES,
    DEFAULT_WX_CODE_ROTATE.maxIntervalMinutes,
  );
  // 输入反了就交换，而不是把上限硬压成下限：65/55 仍应表示 55–65 分钟。
  const low = Math.min(minIntervalMinutes, maxIntervalMinutes);
  const high = Math.max(minIntervalMinutes, maxIntervalMinutes);
  return { enabled, minIntervalMinutes: low, maxIntervalMinutes: high };
}

function resolveRotateDelayMs(cfg: WxCodeRotateConfig, random: () => number = Math.random): number {
  const low = Math.max(1, Math.floor(Number(cfg?.minIntervalMinutes) || DEFAULT_WX_CODE_ROTATE.minIntervalMinutes));
  const high = Math.max(low, Math.floor(Number(cfg?.maxIntervalMinutes) || DEFAULT_WX_CODE_ROTATE.maxIntervalMinutes));
  const ratio = Math.max(0, Math.min(0.999999999, Number(random()) || 0));
  return (low + Math.floor(ratio * (high - low + 1))) * MINUTE_MS;
}

module.exports = {
  DEFAULT_WX_CODE_ROTATE,
  MIN_INTERVAL_MINUTES,
  MAX_INTERVAL_MINUTES,
  normalizeWxCodeRotate,
  resolveRotateDelayMs,
};
