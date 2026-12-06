/**
 * Debug utilities for development logging.
 * These logs are stripped in production builds via dead code elimination.
 */

const isDev = import.meta.env?.DEV ?? (typeof process !== 'undefined' && process.env?.NODE_ENV === 'development');

export function debugLog(prefix: string, ...args: unknown[]): void {
    if (isDev) {
        // eslint-disable-next-line no-console
        console.log(`[${prefix}]`, ...args);
    }
}

export function debugWarn(prefix: string, ...args: unknown[]): void {
    if (isDev) {
        console.warn(`[${prefix}]`, ...args);
    }
}

export function debugError(prefix: string, ...args: unknown[]): void {
    if (isDev) {
        console.error(`[${prefix}]`, ...args);
    }
}
