import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    parseBitbucketRepo,
    parseGitHubRepo,
    parseGitLabRepo,
} from '@lib/git/import-git';
import type { RepoGraph } from '@lib/git/types';

type Provider = 'github' | 'gitlab' | 'bitbucket';

interface SyntheticCommit {
    sha: string;
    parents: string[];
    date: string;
    author?: string;
    message?: string;
}

interface MockRepo {
    commits: Map<string, SyntheticCommit>;
    defaultBranch: string;
    head: string;
    pageSize?: number;
}

interface MockControls {
    failOnUrl?: (url: string, callIndex: number) => Response | null;
    overrideCommits?: (url: string, startSha: string, page: number) => SyntheticCommit[] | null;
    overrideNextUrl?: (url: string, defaultNext: string | undefined) => string | undefined;
}

const sha = (label: string | number) =>
    typeof label === 'number'
        ? label.toString(16).padStart(40, '0')
        : Array.from(label, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('').slice(0, 40).padEnd(40, '0');

const isoAt = (dayOffset: number, minuteOffset = 0) =>
    new Date(Date.UTC(2024, 0, 1 + dayOffset, 12, minuteOffset, 0)).toISOString();

const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });

/** Collect all commits reachable from `startSha`, sorted newest-first (deterministic by date then sha). */
function reachableFrom(repo: MockRepo, startSha: string, untilMs?: number): SyntheticCommit[] {
    const visited = new Set<string>();
    const stack = [startSha];
    const result: SyntheticCommit[] = [];

    while (stack.length > 0) {
        const cur = stack.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const commit = repo.commits.get(cur);
        if (!commit) continue;
        if (untilMs === undefined || Date.parse(commit.date) <= untilMs) {
            result.push(commit);
        }
        for (const parent of commit.parents) {
            if (!visited.has(parent)) stack.push(parent);
        }
    }

    result.sort((a, b) => {
        const diff = Date.parse(b.date) - Date.parse(a.date);
        if (diff !== 0) return diff;
        return b.sha.localeCompare(a.sha);
    });
    return result;
}

function stubProvider(provider: Provider, repo: MockRepo, controls: MockControls = {}) {
    const calls: string[] = [];
    const pageSize = repo.pageSize ?? 100;

    vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            const callIndex = calls.length;
            calls.push(url);

            const forced = controls.failOnUrl?.(url, callIndex);
            if (forced) return forced;

            const u = new URL(url);

            if (provider === 'github') {
                if (u.pathname.endsWith('/commits')) {
                    const startSha = u.searchParams.get('sha') || repo.head;
                    const page = Number(u.searchParams.get('page') || '1');
                    const untilParam = u.searchParams.get('until');
                    const untilMs = untilParam ? Date.parse(untilParam) : undefined;
                    const overridden = controls.overrideCommits?.(url, startSha, page);
                    const list = overridden ?? reachableFrom(repo, startSha, untilMs).slice((page - 1) * pageSize, page * pageSize);
                    return jsonResponse(
                        list.map((c) => ({
                            sha: c.sha,
                            parents: c.parents.map((p) => ({ sha: p })),
                            commit: {
                                message: c.message ?? `Commit ${c.sha.slice(0, 6)}`,
                                author: { name: c.author ?? 'Ada', date: c.date },
                            },
                        }))
                    );
                }
                if (u.pathname.endsWith('/branches')) {
                    return jsonResponse([{ name: repo.defaultBranch, commit: { sha: repo.head } }]);
                }
                return jsonResponse({ default_branch: repo.defaultBranch });
            }

            if (provider === 'gitlab') {
                if (u.pathname.endsWith('/repository/commits')) {
                    const startSha = u.searchParams.get('ref_name') || repo.head;
                    const page = Number(u.searchParams.get('page') || '1');
                    const untilParam = u.searchParams.get('until');
                    const untilMs = untilParam ? Date.parse(untilParam) : undefined;
                    const overridden = controls.overrideCommits?.(url, startSha, page);
                    const list = overridden ?? reachableFrom(repo, startSha, untilMs).slice((page - 1) * pageSize, page * pageSize);
                    return jsonResponse(
                        list.map((c) => ({
                            id: c.sha,
                            title: c.message ?? `Commit ${c.sha.slice(0, 6)}`,
                            message: c.message ?? `Commit ${c.sha.slice(0, 6)}`,
                            author_name: c.author ?? 'Ada',
                            author_email: 'ada@example.test',
                            created_at: c.date,
                            parent_ids: c.parents,
                        }))
                    );
                }
                if (u.pathname.endsWith('/repository/branches')) {
                    return jsonResponse([{ name: repo.defaultBranch, commit: { id: repo.head } }]);
                }
                return jsonResponse({ default_branch: repo.defaultBranch });
            }

            // bitbucket
            if (u.pathname.includes('/commits')) {
                const match = u.pathname.match(/\/commits\/([^/]+)$/);
                const startSha = match ? decodeURIComponent(match[1]) : repo.head;
                const page = Number(u.searchParams.get('page') || '1');
                const overridden = controls.overrideCommits?.(url, startSha, page);
                const all = overridden ? null : reachableFrom(repo, startSha);
                const slice = overridden ?? all!.slice((page - 1) * pageSize, page * pageSize);
                const hasMore = overridden ? false : page * pageSize < all!.length;
                const defaultNext = hasMore
                    ? `${u.origin}${u.pathname}?pagelen=${pageSize}&page=${page + 1}`
                    : undefined;
                const next = controls.overrideNextUrl ? controls.overrideNextUrl(url, defaultNext) : defaultNext;
                return jsonResponse({
                    values: slice.map((c) => ({
                        hash: c.sha,
                        date: c.date,
                        message: c.message ?? `Commit ${c.sha.slice(0, 6)}`,
                        parents: c.parents.map((p) => ({ hash: p })),
                        author: { raw: `${c.author ?? 'Ada'} <ada@example.test>` },
                    })),
                    ...(next ? { next } : {}),
                });
            }
            if (u.pathname.includes('/refs/branches')) {
                return jsonResponse({ values: [{ name: repo.defaultBranch, target: { hash: repo.head } }] });
            }
            return jsonResponse({ mainbranch: { name: repo.defaultBranch } });
        })
    );

    return calls;
}

function parseRepo(
    provider: Provider,
    options: Parameters<typeof parseGitHubRepo>[1] = {}
): Promise<RepoGraph> {
    if (provider === 'github') return parseGitHubRepo('ada/engine', options);
    if (provider === 'gitlab') return parseGitLabRepo('ada/engine', options);
    return parseBitbucketRepo('ada/engine', options);
}

/**
 * Nested merge DAG:
 *       M (day 10)
 *      / \
 *    P1   P2 (day 9)
 *    |    |\
 *   A1   B1 C1 (day 7)
 *    |    |  |
 *    \   /  C2 (day 6)
 *     \ /  /
 *     Base (day 5)
 *      |
 *     Root (day 4)
 */
function buildNestedMergeRepo(): { repo: MockRepo; ids: Record<string, string> } {
    const ids = {
        M: sha('M'),
        P1: sha('P1'),
        A1: sha('A1'),
        P2: sha('P2'),
        B1: sha('B1'),
        C1: sha('C1'),
        C2: sha('C2'),
        Base: sha('Base'),
        Root: sha('Root'),
    };
    const list: SyntheticCommit[] = [
        { sha: ids.M, parents: [ids.P1, ids.P2], date: isoAt(10) },
        { sha: ids.P1, parents: [ids.A1], date: isoAt(9, 10) },
        { sha: ids.P2, parents: [ids.B1, ids.C1], date: isoAt(9, 5) },
        { sha: ids.A1, parents: [ids.Base], date: isoAt(8) },
        { sha: ids.B1, parents: [ids.Base], date: isoAt(7, 30) },
        { sha: ids.C1, parents: [ids.C2], date: isoAt(7) },
        { sha: ids.C2, parents: [ids.Base], date: isoAt(6) },
        { sha: ids.Base, parents: [ids.Root], date: isoAt(5) },
        { sha: ids.Root, parents: [], date: isoAt(4) },
    ];
    return {
        ids,
        repo: {
            commits: new Map(list.map((c) => [c.sha, c])),
            defaultBranch: 'main',
            head: ids.M,
        },
    };
}

/**
 * Merge with deep shared ancestry (250 shared commits spanning 3 pages of 100):
 *     M -> [P1, P2]
 *     P1 -> A1 -> Base -> Old1 -> ... -> Old250
 *     P2 -> B1 -> Base -> Old1 -> ... -> Old250
 */
function buildDeepSharedAncestryRepo(): { repo: MockRepo; totalCommits: number; ids: Record<string, string> } {
    const commits = new Map<string, SyntheticCommit>();
    const oldCount = 250;
    for (let i = oldCount; i >= 1; i--) {
        const id = sha(i);
        const parent = i < oldCount ? [sha(i + 1)] : [];
        commits.set(id, { sha: id, parents: parent, date: isoAt(0, oldCount - i) });
    }
    const Base = sha('Base');
    commits.set(Base, { sha: Base, parents: [sha(1)], date: isoAt(2) });
    const A1 = sha('A1');
    commits.set(A1, { sha: A1, parents: [Base], date: isoAt(3) });
    const P1 = sha('P1');
    commits.set(P1, { sha: P1, parents: [A1], date: isoAt(4) });
    const B1 = sha('B1');
    commits.set(B1, { sha: B1, parents: [Base], date: isoAt(3, 30) });
    const P2 = sha('P2');
    commits.set(P2, { sha: P2, parents: [B1], date: isoAt(4, 30) });
    const M = sha('M');
    commits.set(M, { sha: M, parents: [P1, P2], date: isoAt(5) });

    return {
        ids: { M, P1, P2, A1, B1, Base },
        totalCommits: oldCount + 6,
        repo: { commits, defaultBranch: 'main', head: M },
    };
}

/** Single linear chain c_count -> ... -> c_1. */
function buildLinearRepo(count: number): { repo: MockRepo; head: string } {
    const commits = new Map<string, SyntheticCommit>();
    for (let i = 1; i <= count; i++) {
        commits.set(sha(i), {
            sha: sha(i),
            parents: i > 1 ? [sha(i - 1)] : [],
            date: isoAt(0, i),
        });
    }
    return {
        head: sha(count),
        repo: { commits, defaultBranch: 'main', head: sha(count) },
    };
}

const providers: Provider[] = ['github', 'gitlab', 'bitbucket'];

describe('multi-provider history continuation and partial-failure contracts', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    describe.each(providers)('%s', (provider) => {
        it('traverses all missing parents across nested merges without declaring partial history complete', async () => {
            const { repo, ids } = buildNestedMergeRepo();
            const calls = stubProvider(provider, repo);

            const initial = await parseRepo(provider, { maxCommits: 1 });
            expect(initial.commits.size).toBe(1);
            expect(initial.commits.has(ids.M)).toBe(true);
            expect(initial.coverageWarning).toContain('limit');

            calls.length = 0;
            const extended = await parseRepo(provider, { maxCommits: 20, existingGraph: initial });

            expect([...extended.commits.keys()].sort()).toEqual(Object.values(ids).sort());
            expect(extended.coverageWarning).toBeUndefined();
            // Continuation should not refetch repo metadata or branches or the already-loaded head M.
            expect(calls.every((u) => u.includes('/commits'))).toBe(true);
            if (provider === 'github') {
                expect(calls.some((u) => u.includes(`sha=${ids.P1}`))).toBe(true);
                expect(calls.some((u) => u.includes(`sha=${ids.P2}`))).toBe(true);
            } else if (provider === 'gitlab') {
                expect(calls.some((u) => u.includes(`ref_name=${ids.P1}`))).toBe(true);
                expect(calls.some((u) => u.includes(`ref_name=${ids.P2}`))).toBe(true);
            } else {
                expect(calls.some((u) => u.includes(`/commits/${ids.P1}`))).toBe(true);
                expect(calls.some((u) => u.includes(`/commits/${ids.P2}`))).toBe(true);
            }
        });

        it('deduplicates shared ancestry and stops paging a second branch once it meets loaded commits', async () => {
            const { repo, totalCommits, ids } = buildDeepSharedAncestryRepo();
            const calls = stubProvider(provider, repo);

            const initial = await parseRepo(provider, { maxCommits: 1 });
            expect(initial.commits.size).toBe(1);

            calls.length = 0;
            const extended = await parseRepo(provider, { maxCommits: 500, existingGraph: initial });

            expect(extended.commits.size).toBe(totalCommits);
            expect(extended.coverageWarning).toBeUndefined();
            // P1 needs 3 pages (P1, A1, Base, Old1..Old250 = 253 commits).
            // P2 hits already-loaded Base on page 1, so it must stop after 1 request (4 total, not 6).
            expect(calls).toHaveLength(4);
            const p2Calls = calls.filter((u) => u.includes(ids.P2));
            expect(p2Calls).toHaveLength(1);
        });

        it('still loads nested merge parents pushed past page 1 by deep shared ancestry without re-paging shared commits', async () => {
            const commits = new Map<string, SyntheticCommit>();
            const oldCount = 250;
            for (let i = oldCount; i >= 1; i--) {
                const id = sha(i);
                const parent = i < oldCount ? [sha(i + 1)] : [];
                commits.set(id, { sha: id, parents: parent, date: isoAt(2, oldCount - i) });
            }
            const Base = sha('Base');
            commits.set(Base, { sha: Base, parents: [sha(1)], date: isoAt(4) });
            const A1 = sha('A1');
            commits.set(A1, { sha: A1, parents: [Base], date: isoAt(5) });
            const P1 = sha('P1');
            commits.set(P1, { sha: P1, parents: [A1], date: isoAt(6) });
            const C2 = sha('C2');
            // Older than Old1..Old250 so C1/C2 are pushed past page 1 of P2.
            commits.set(C2, { sha: C2, parents: [sha(oldCount)], date: isoAt(0, 10) });
            const C1 = sha('C1');
            commits.set(C1, { sha: C1, parents: [C2], date: isoAt(0, 20) });
            const B1 = sha('B1');
            commits.set(B1, { sha: B1, parents: [Base], date: isoAt(5, 30) });
            const P2 = sha('P2');
            commits.set(P2, { sha: P2, parents: [B1, C1], date: isoAt(6, 30) });
            const M = sha('M');
            commits.set(M, { sha: M, parents: [P1, P2], date: isoAt(7) });

            const repo: MockRepo = { commits, defaultBranch: 'main', head: M };
            const calls = stubProvider(provider, repo);

            const initial = await parseRepo(provider, { maxCommits: 1 });
            expect(initial.commits.size).toBe(1);

            calls.length = 0;
            const extended = await parseRepo(provider, { maxCommits: 500, existingGraph: initial });

            expect(extended.commits.size).toBe(oldCount + 8);
            expect(extended.commits.has(C1)).toBe(true);
            expect(extended.commits.has(C2)).toBe(true);
            expect(extended.coverageWarning).toBeUndefined();
            // 3 pages for P1 + 1 page for P2 (stops on Base) + 1 page for C1 = 5 requests total.
            expect(calls).toHaveLength(5);
            expect(calls.filter((u) => u.includes(P2))).toHaveLength(1);
            expect(calls.filter((u) => u.includes(C1))).toHaveLength(1);
        });

        it('keeps the fast path for a single linear chain without redundant fetches', async () => {
            const { repo } = buildLinearRepo(250);
            const calls = stubProvider(provider, repo);

            const initial = await parseRepo(provider, { maxCommits: 100 });
            expect(initial.commits.size).toBe(100);
            expect(initial.coverageWarning).toContain('limit');

            calls.length = 0;
            const extended = await parseRepo(provider, { maxCommits: 500, existingGraph: initial });

            expect(extended.commits.size).toBe(250);
            expect(extended.coverageWarning).toBeUndefined();
            // 150 remaining commits at 100/page = exactly 2 sequential requests from sha(150).
            expect(calls).toHaveLength(2);
            expect(calls[0]).toContain(sha(150));
            expect(calls[1]).toContain(sha(150));
        });

        it('honors ordinary multi-page pagination and commit caps', async () => {
            const { repo } = buildLinearRepo(230);
            const calls = stubProvider(provider, repo);

            const full = await parseRepo(provider, { maxCommits: 300 });
            expect(full.commits.size).toBe(230);
            expect(full.coverageWarning).toBeUndefined();

            calls.length = 0;
            const capped = await parseRepo(provider, { maxCommits: 120 });
            expect(capped.commits.size).toBe(120);
            expect(capped.coverageWarning).toContain('limit');
            const commitCalls = calls.filter((u) => u.includes('/commits'));
            expect(commitCalls).toHaveLength(2);
        });

        it('marks a short first page as incomplete when its last parent is missing', async () => {
            const { repo } = buildLinearRepo(5);
            stubProvider(provider, repo, {
                overrideCommits: () => [repo.commits.get(repo.head)!],
            });
            const graph = await parseRepo(provider, { maxCommits: 100 });
            expect(graph.commits.size).toBe(1);
            expect(graph.coverageWarning).toContain('stopped');
        });

        it('honors maxCommits mid-merge and lets a later Load More finish remaining parents', async () => {
            const { repo, ids } = buildNestedMergeRepo();
            const calls = stubProvider(provider, repo);

            const step1 = await parseRepo(provider, { maxCommits: 1 });
            expect(step1.commits.size).toBe(1);
            expect(step1.coverageWarning).toContain('limit');

            calls.length = 0;
            // Cap at 5 commits: finishes P1 -> A1 -> Base -> Root (4 commits), hits limit before P2.
            const step2 = await parseRepo(provider, { maxCommits: 5, existingGraph: step1 });
            expect(step2.commits.size).toBe(5);
            expect(step2.coverageWarning).toContain('limit');
            expect(step2.commits.has(ids.P2)).toBe(false);
            expect(calls).toHaveLength(1);

            calls.length = 0;
            const step3 = await parseRepo(provider, { maxCommits: 20, existingGraph: step2 });
            expect([...step3.commits.keys()].sort()).toEqual(Object.values(ids).sort());
            expect(step3.coverageWarning).toBeUndefined();
            // Only fetches P2's branch now.
            expect(calls).toHaveLength(1);
            expect(calls[0]).toContain(ids.P2);
        });

        it('does not fetch or emit a false limit warning when existingGraph is already complete at maxCommits', async () => {
            const { repo } = buildLinearRepo(3);
            const calls = stubProvider(provider, repo);

            const initial = await parseRepo(provider, { maxCommits: 10 });
            expect(initial.commits.size).toBe(3);
            expect(initial.coverageWarning).toBeUndefined();

            calls.length = 0;
            const extended = await parseRepo(provider, { maxCommits: 3, existingGraph: initial });
            expect(extended.commits.size).toBe(3);
            expect(extended.coverageWarning).toBeUndefined();
            expect(calls).toHaveLength(0);
        });

        it('restores branch names when a second page succeeds on retry', async () => {
            const { repo } = buildLinearRepo(150);
            repo.defaultBranch = 'develop';
            let failed = false;
            stubProvider(provider, repo, {
                failOnUrl(url) {
                    if (url.includes('/branches')) {
                        const branches = [['main', sha(5)], ['develop', repo.head]];
                        if (provider === 'bitbucket') {
                            return jsonResponse({ values: branches.map(([name, hash]) => ({ name, target: { hash } })) });
                        }
                        return jsonResponse(branches.map(([name, id]) => ({
                            name, commit: provider === 'gitlab' ? { id } : { sha: id },
                        })));
                    }
                    if (failed || !url.includes('page=2')) return null;
                    failed = true;
                    return new Response('temporarily unavailable', { status: 503 });
                },
            });
            const partial = await parseRepo(provider, { maxCommits: 200 });
            expect(partial.commits.size).toBe(100);
            expect(partial.coverageWarning).toContain('stopped');

            const complete = await parseRepo(provider, { existingGraph: partial, maxCommits: 200 });
            expect(complete.commits.size).toBe(150);
            expect(complete.coverageWarning).toBeUndefined();
            expect(complete.heads.get(repo.defaultBranch)).toBe(repo.head);
            expect(complete.defaultHead).toBe(repo.head);
            expect(complete.commits.has(complete.defaultHead)).toBe(true);
        });

        it('preserves honest partial counts and warns when interrupted mid-continuation without retrying', async () => {
            const { repo, ids } = buildNestedMergeRepo();
            const calls = stubProvider(provider, repo, {
                failOnUrl: (url) => (url.includes(ids.P2) ? new Response('rate limited', { status: 429 }) : null),
            });

            const initial = await parseRepo(provider, { maxCommits: 1 });
            calls.length = 0;

            const partial = await parseRepo(provider, { maxCommits: 20, existingGraph: initial });
            // M + P1 + A1 + Base + Root were loaded before P2 failed.
            expect(partial.commits.size).toBe(5);
            expect(partial.commits.has(ids.P1)).toBe(true);
            expect(partial.commits.has(ids.P2)).toBe(false);
            expect(partial.coverageWarning).toContain('stopped');
            // Tried P1 once, P2 once (failed -> stopped immediately, no retries).
            expect(calls).toHaveLength(2);
        });

        it('honors until cutoffs during multi-branch continuation and skips clock-skewed parents without looping', async () => {
            const ids = {
                M: sha('M'),
                P1: sha('P1'),
                P2: sha('P2'),
                SkewParent: sha('Skew'),
                Base: sha('Base'),
            };
            const cutoffMs = Date.parse(isoAt(10));
            const commits = new Map<string, SyntheticCommit>([
                [ids.M, { sha: ids.M, parents: [ids.P1, ids.P2], date: isoAt(10) }],
                [ids.P1, { sha: ids.P1, parents: [ids.SkewParent, ids.Base], date: isoAt(9) }],
                [ids.P2, { sha: ids.P2, parents: [ids.Base], date: isoAt(8) }],
                // SkewParent is newer than cutoffMs even though it's a parent of P1.
                [ids.SkewParent, { sha: ids.SkewParent, parents: [ids.Base], date: isoAt(15) }],
                [ids.Base, { sha: ids.Base, parents: [], date: isoAt(5) }],
            ]);
            const repo: MockRepo = { commits, defaultBranch: 'main', head: ids.M };
            const calls = stubProvider(provider, repo);

            const initial = await parseRepo(provider, { maxCommits: 1, until: cutoffMs });
            expect(initial.commits.size).toBe(1);
            expect(initial.commits.has(ids.M)).toBe(true);

            calls.length = 0;
            const extended = await parseRepo(provider, { maxCommits: 20, until: cutoffMs, existingGraph: initial });

            expect([...extended.commits.keys()].sort()).toEqual([ids.Base, ids.M, ids.P1, ids.P2].sort());
            expect(extended.commits.has(ids.SkewParent)).toBe(false);
            expect(extended.coverageWarning).toBeUndefined();
            // Continuation targets missing parents directly without retrying SkewParent in a loop.
            expect(calls.some((u) => u.includes(ids.P1))).toBe(true);
            expect(calls.some((u) => u.includes(ids.P2))).toBe(true);
            expect(calls.length).toBeLessThanOrEqual(4);
        });

        it('avoids unbounded retries when a missing parent returns empty or duplicate-only pages', async () => {
            const { repo, ids } = buildNestedMergeRepo();
            const calls = stubProvider(provider, repo, {
                overrideCommits: (_url, startSha) => (startSha === ids.P2 ? [] : null),
            });

            const initial = await parseRepo(provider, { maxCommits: 1 });
            calls.length = 0;

            const emptyResult = await parseRepo(provider, { maxCommits: 20, existingGraph: initial });
            expect(emptyResult.commits.size).toBe(5);
            expect(emptyResult.commits.has(ids.P2)).toBe(false);
            // Must not claim merge history is complete when P2 is still missing.
            expect(emptyResult.coverageWarning).toContain('stopped');
            expect(calls.filter((u) => u.includes(ids.P2))).toHaveLength(1);

            // Duplicate-only full page (100 already-loaded commits) for P2 must also terminate in 1 request.
            const dupPage = Array.from({ length: 100 }, () => repo.commits.get(ids.Base)!);
            const dupCalls = stubProvider(provider, repo, {
                overrideCommits: (_url, startSha) => (startSha === ids.P2 ? dupPage : null),
            });
            const dupResult = await parseRepo(provider, { maxCommits: 20, existingGraph: initial });
            expect(dupResult.commits.size).toBe(5);
            expect(dupResult.commits.has(ids.P2)).toBe(false);
            expect(dupResult.coverageWarning).toContain('stopped');
            expect(dupCalls.filter((u) => u.includes(ids.P2))).toHaveLength(1);
        });
    });

    describe('Bitbucket partial failure regressions', () => {
        it('preserves imported commits and emits truthful coverage warning when a later page fails', async () => {
            const { repo } = buildLinearRepo(150);
            stubProvider('bitbucket', repo, {
                failOnUrl: (url) => (url.includes('page=2') ? new Response('service unavailable', { status: 503 }) : null),
            });

            const graph = await parseBitbucketRepo('ada/engine', { maxCommits: 500 });
            expect(graph.commits.size).toBe(100);
            expect(graph.coverageWarning).toBe('The provider stopped returning pages. Try importing again later.');
        });

        it('breaks out of a cyclic Bitbucket next URL without looping', async () => {
            const { repo } = buildLinearRepo(5);
            const calls = stubProvider('bitbucket', repo, {
                overrideNextUrl: (url) => url,
            });

            const graph = await parseBitbucketRepo('ada/engine', { maxCommits: 100 });
            expect(graph.commits.size).toBe(5);
            expect(calls.filter((u) => u.includes('/commits'))).toHaveLength(1);
        });
    });
});
