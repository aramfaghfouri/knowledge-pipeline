/**
 * Structured logging via Pino (Phase 4 lite).
 *
 * Replaces ad-hoc `console.log` calls in the worker. Single shared logger
 * instance; module-scoped child loggers keep correlation context.
 *
 * Why Pino: fast, structured-by-default, JSON-streaming output, easy to
 * pipe to log aggregators later. Pretty-prints to stderr in dev when
 * stdout is a TTY.
 *
 * Log levels:
 *   - trace: per-stage tool calls (very verbose)
 *   - debug: stage start/end, memo hits/misses
 *   - info: pipeline-level events (commit started, commit succeeded)
 *   - warn: degraded paths (Phase 1.5 fallback, truncation applied)
 *   - error: stage failures, fail-loud
 *
 * Configuration:
 *   - LOG_LEVEL env var overrides (default: "info")
 *   - LOG_PRETTY=1 forces pretty output even when not on a TTY
 *   - Tests set LOG_LEVEL=silent unless explicitly debugging
 */

import process from "node:process";

import pino from "pino";

const isTty = process.stdout.isTTY === true;
const wantPretty = process.env.LOG_PRETTY === "1" || isTty;
const level = process.env.LOG_LEVEL ?? "info";

export const logger = pino({
  level,
  // Avoid the Pino default `pid` and `hostname` keys — they're noise in our
  // pipeline logs. Override base.
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
  ...(wantPretty
    ? {
        transport: {
          target: "pino-pretty",
          options: {
            colorize: true,
            translateTime: "HH:MM:ss.l",
            ignore: "pid,hostname",
          },
        },
      }
    : {}),
});

/** Build a child logger with stable correlation context (e.g. `{ sha }`). */
export function childLogger(context: Record<string, unknown>): pino.Logger {
  return logger.child(context);
}

/** Suppress all output. Used by tests to avoid noisy logs. */
export function silenceForTests(): void {
  logger.level = "silent";
}
