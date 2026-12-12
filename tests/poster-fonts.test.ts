import { expect, it, vi } from 'vitest';
import { ensureFontsReady } from '@lib/art/fonts';

it('shares pending stylesheets and waits for the poster weights before reporting readiness', async () => {
    const load = vi.fn().mockResolvedValue([]);
    vi.stubGlobal('document', {
        fonts: { load, ready: Promise.resolve() },
        head: { appendChild: vi.fn() },
        createElement: () => ({ remove: vi.fn() }),
    });
    try {
        const append = vi.mocked(document.head.appendChild);
        const a = ensureFontsReady(['Syne']);
        const b = ensureFontsReady(['Syne']);
        expect(append).toHaveBeenCalledTimes(1);
        expect(load).not.toHaveBeenCalled();
        const link = append.mock.calls[0][0] as HTMLLinkElement;
        link.onload?.(new Event('load'));
        await Promise.all([a, b]);
        expect(new Set(load.mock.calls.map(([face]) => face))).toEqual(new Set(["600 16px 'Syne'", "700 16px 'Syne'"]));

        const offline = ensureFontsReady(['Anton']);
        const failed = append.mock.calls[1][0] as HTMLLinkElement;
        failed.onerror?.(new Event('error'));
        await offline;
        const retry = ensureFontsReady(['Anton']);
        expect(append).toHaveBeenCalledTimes(3);
        const replacement = append.mock.calls[2][0] as HTMLLinkElement;
        replacement.onload?.(new Event('load'));
        await retry;
    } finally {
        vi.unstubAllGlobals();
    }
});
