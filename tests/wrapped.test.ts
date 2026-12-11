import { afterEach, describe, expect, it, vi } from 'vitest';
import { canExtendProfile, extendProfileSearch, githubLogin, searchProfile } from '@lib/git/profile';
import { summarizeYear } from '@lib/art/year';
import { yearPrint, type PrintOptions } from '@lib/art/year-print';
import { parseGitHubRepo } from '@lib/git/import-git';

const hit = (i: number) => ({
    sha: i.toString(16).padStart(40, '0'),
    author: { login: 'Sky' },
    repository: { private: false, id: i % 2, full_name: 'sky/project' },
    commit: { author: { date: '2024-02-29T10:00:00Z', email: 'hidden@example.org' }, message: 'Private words' },
});
const signal = new AbortController().signal;
const page = (items: unknown[], total = items.length, partial = false) =>
    Response.json({ items, total_count: total, incomplete_results: partial });
const batch = Array.from({ length: 100 }, (_, i) => hit(i));

afterEach(() => vi.unstubAllGlobals());

describe('public profile search', () => {
    it('accepts a login or a profile and rejects other hosts, repositories and query syntax', () => {
        for (const value of ['Sky', '@Sky', 'github.com/Sky/', 'https://github.com/Sky?tab=repositories']) {
            expect(githubLogin(value)).toBe('Sky');
        }
        for (const value of ['github.com/sky/project', 'gitlab.com/sky', 'me@example.org', 'sky repo:x/y', 'a'.repeat(40)]) {
            expect(githubLogin(value)).toBeNull();
        }
    });

    it('queries a calendar year, pages anonymously, deduplicates SHAs and discards personal fields', async () => {
        const fetcher = vi.fn().mockResolvedValueOnce(page(batch, 102)).mockResolvedValueOnce(page([hit(99), hit(101)], 102));
        vi.stubGlobal('fetch', fetcher);
        const result = await searchProfile('sky', 2024, signal);
        const [url, init] = fetcher.mock.calls[1];
        expect(new URL(url).searchParams.get('q')).toBe('author:sky author-date:2024-01-01..2024-12-31');
        expect(new URL(url).searchParams.get('page')).toBe('2');
        expect(init.credentials).toBe('omit');
        expect(init.headers).toEqual({ Accept: 'application/vnd.github+json' });
        expect(result).toEqual({ dates: Array(101).fill(Date.UTC(2024, 1, 29, 10)), repositories: 2, warning: '' });
    });

    it('excludes unverified, private, other-author and out-of-year hits', async () => {
        vi.stubGlobal('fetch', async () => page([hit(0), { ...hit(1), repository: { id: 5, private: true } },
            { ...hit(2), author: null }, { ...hit(3), author: { login: 'Else' } }, { ...hit(4), repository: {} },
            { ...hit(5), commit: { author: { date: '2025-01-01T00:00:00Z' } } }]));
        const result = await searchProfile('sky', 2024, signal);
        expect(result.dates).toHaveLength(1);
        expect(result.repositories).toBe(1);
        expect(result.warning).toContain('skipped');
    });

    it('keeps partial pages and distinguishes rate limits, incomplete results and zero hits', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(page(batch, 105))
            .mockResolvedValueOnce(new Response(null, { status: 429 })).mockResolvedValueOnce(page([hit(0)], 1, true))
            .mockResolvedValueOnce(page([])).mockResolvedValueOnce(new Response(null, { status: 403 })));
        const read = () => searchProfile('sky', 2024, signal);
        const partial = await read();
        expect(partial.dates).toHaveLength(100);
        expect(partial.warning).toContain('limited');
        expect((await read()).warning).toContain('incomplete');
        expect((await read()).dates).toEqual([]);
        await expect(read()).rejects.toThrow('limited');
    });

    it('stops at the search ceiling and marks the result', async () => {
        const fetcher = vi.fn(async () => page(batch, 1001));
        vi.stubGlobal('fetch', fetcher);
        const result = await searchProfile('sky', 2024, signal);
        expect(result.warning).toContain('1,000');
        expect(canExtendProfile(result)).toBe(true);
        expect(fetcher).toHaveBeenCalledTimes(10);
    });

    it('extends capped profiles via bounded date windows, deduplicates SHAs, and clears partial when complete', async () => {
        const makeDatedHit = (id: number, iso: string, repoId = 1) => ({
            sha: id.toString(16).padStart(40, '0'),
            author: { login: 'Sky' },
            repository: { private: false, id: repoId, full_name: 'sky/hidden' },
            commit: { author: { date: iso, email: 'hidden@example.org' }, message: 'Private' },
        });
        // 1,000 commits in Mar..Dec plus 250 older commits in Jan..Feb (total 1,250)
        const allCommits = [
            ...Array.from({ length: 1000 }, (_, i) => makeDatedHit(i + 1, `2024-03-${String((i % 28) + 1).padStart(2, '0')}T12:00:00Z`, 1)),
            ...Array.from({ length: 150 }, (_, i) => makeDatedHit(1001 + i, `2024-02-${String((i % 28) + 1).padStart(2, '0')}T12:00:00Z`, 2)),
            ...Array.from({ length: 100 }, (_, i) => makeDatedHit(1151 + i, `2024-01-${String((i % 28) + 1).padStart(2, '0')}T12:00:00Z`, 3)),
        ];
        const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            expect(init?.credentials).toBe('omit');
            const url = new URL(String(input));
            const q = url.searchParams.get('q') ?? '';
            const m = q.match(/author-date:(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/);
            const [, lo, hi] = m!;
            const pg = Number(url.searchParams.get('page') ?? '1');
            const matched = allCommits.filter(c => {
                const day = c.commit.author.date.slice(0, 10);
                return day >= lo && day <= hi;
            });
            return page(matched.slice((pg - 1) * 100, pg * 100), matched.length);
        });
        vi.stubGlobal('fetch', fetcher);

        const initial = await searchProfile('sky', 2024, signal);
        expect(initial.dates).toHaveLength(1000);
        expect(initial.warning).toContain('1,000');
        expect(canExtendProfile(initial)).toBe(true);

        const extended = await extendProfileSearch('sky', 2024, initial, signal, { maxRequests: 24 });
        expect(extended.dates).toHaveLength(1250);
        expect(extended.repositories).toBe(3);
        expect(extended.warning).toBe('');
        expect(canExtendProfile(extended)).toBe(false);
    });

    it('keeps the partial label if an older date window returns fewer hits than it reports', async () => {
        vi.stubGlobal('fetch', async () => page(batch, 1001));
        const initial = await searchProfile('sky', 2024, signal);
        vi.stubGlobal('fetch', async () => page([], 1));
        const extended = await extendProfileSearch('sky', 2024, initial, signal);
        expect(extended.warning).toContain('incomplete');
        expect(extended.dates).toEqual(initial.dates);
    });

    it('enforces the extra request budget, preserves rate-limit partial results, and honors cancellation', async () => {
        const makeDatedHit = (id: number, iso: string) => ({
            sha: id.toString(16).padStart(40, '0'),
            author: { login: 'Sky' },
            repository: { private: false, id: 1 },
            commit: { author: { date: iso } },
        });
        const initialBatch = Array.from({ length: 100 }, (_, i) => makeDatedHit(i + 1, '2024-06-15T10:00:00Z'));
        let call = 0;
        vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
            if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            call++;
            if (call <= 10) return page(initialBatch, 1500);
            if (call === 11) return page([makeDatedHit(999, '2024-06-01T10:00:00Z')], 1);
            if (call === 12) return new Response(null, { status: 429 });
            return page([], 0);
        }));

        const initial = await searchProfile('sky', 2024, signal);
        expect(canExtendProfile(initial)).toBe(true);

        // Rate limit on request 2 of extension preserves all previous + newly fetched commits
        const rateLimited = await extendProfileSearch('sky', 2024, initial, signal, { maxRequests: 5 });
        expect(rateLimited.dates).toHaveLength(101);
        expect(rateLimited.warning).toContain('limited');
        expect(canExtendProfile(rateLimited)).toBe(true);

        // Budget of 1 stops early with honest partial label
        const budgeted = await extendProfileSearch('sky', 2024, rateLimited, signal, { maxRequests: 1 });
        expect(budgeted.warning).toContain('extra request');
        expect(canExtendProfile(budgeted)).toBe(true);

        // Aborted controller cancels cleanly
        const aborted = new AbortController();
        aborted.abort();
        await expect(extendProfileSearch('sky', 2024, budgeted, aborted.signal)).rejects.toThrow();
    });

    it('flags interrupted repository pagination below the import cap', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ default_branch: 'main' }))
            .mockResolvedValueOnce(Response.json([]))
            .mockResolvedValueOnce(Response.json(batch.map(c => ({ ...c, parents: [] }))))
            .mockResolvedValueOnce(new Response(null, { status: 403 })));
        const graph = await parseGitHubRepo('sky/project');
        expect(graph.commits.size).toBe(100);
        expect(graph.coverageWarning).toContain('stopped');
    });
});

describe('annual review', () => {
    it('counts leap days and UTC streaks independently of order and time zone', () => {
        const data = summarizeYear(2024, ['2024-03-01', '2024-02-28', '2024-02-29', '2024-03-01T00:30:00+02:00',
            '2024-12-31T23:30:00-02:00', '2023-12-31', 'invalid'].map(Date.parse));
        expect(data.days).toHaveLength(366);
        expect(data).toMatchObject({ active: 3, streak: 3, peakDay: 'Feb 29', streakRange: 'Feb 28 to Mar 1', peakCount: 2, count: 4, peakMonth: 1 });
        expect(data.monthly.slice(0, 3)).toEqual([0, 3, 1]);
    });

    it('draws reproducible, distinct prints by date and preserves partial coverage on both', () => {
        const data = summarizeYear(2024, [Date.UTC(2024, 1, 1)]);
        const opts: PrintOptions = { ink: 'Tide', source: 'Public GitHub', singleAuthor: true, partial: true, art: false };
        const svg = yearPrint(data, opts);
        expect(svg).toBe(yearPrint(data, opts));
        expect(svg).not.toBe(yearPrint(summarizeYear(2024, [Date.UTC(2024, 2, 1)]), opts));
        const art = yearPrint(data, { ...opts, art: true });
        expect(svg).not.toBe(art);
        for (const print of [svg, art]) {
            expect(print).toContain('Public GitHub · One author · Partial');
            expect(print).not.toMatch(/NaN|Infinity|href=/);
        }
    });
});
