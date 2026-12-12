import type { XClientLogger } from './types.js';

const silent: XClientLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

let current: XClientLogger = silent;

/**
 * Install a process-wide logger for the client. The default is silent so a
 * library consumer never gets surprise output; the API service wires pino in.
 */
export function setXClientLogger(logger: XClientLogger | null): void {
  current = logger ?? silent;
}

export function getXClientLogger(): XClientLogger {
  return current;
}
