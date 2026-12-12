import { useEffect, useMemo, useRef, useState } from 'react';
import { downloadBlob } from '@lib/art/export';
import { inks, yearPrint, type PrintOptions, type YearInk, type YearSource } from '@lib/art/year-print';
import { months, summarizeYear, type YearSummary } from '@lib/art/year';
import {
    canExtendProfile,
    EXTENDED_PROFILE_REQUEST_BUDGET,
    extendProfileSearch,
    profileYears,
    searchProfile,
    type ProfileYear,
} from '@lib/git/profile';
import type { RepoGraph } from '@lib/git/types';
import { useGraphStore, type Profile } from '@lib/store/graph-store';
import { loadMoreHistory } from '@lib/store/load-history';

const providers = { github: 'GitHub repo', gitlab: 'GitLab repo', bitbucket: 'Bitbucket repo' } as const;

const MAX_PROFILE_CACHE = 24;
const profileCache = new Map<string, ProfileYear>();

function cacheProfile(key: string, value: ProfileYear) {
    if (profileCache.size >= MAX_PROFILE_CACHE) {
        const oldest = profileCache.keys().next().value;
        if (oldest !== undefined) profileCache.delete(oldest);
    }
    profileCache.set(key, value);
}

const MAX_PNG_CACHE = 8;
const pngBlobCache = new Map<string, Promise<Blob>>();
const MAX_SVG_URL_CACHE = 10;
const svgAssetCache = new Map<string, { blob: Blob; url: string }>();

function getSvgAsset(svg: string): { blob: Blob; url: string } {
    const existing = svgAssetCache.get(svg);
    if (existing) {
        svgAssetCache.delete(svg);
        svgAssetCache.set(svg, existing);
        return existing;
    }
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    if (svgAssetCache.size >= MAX_SVG_URL_CACHE) {
        const oldestKey = svgAssetCache.keys().next().value;
        if (oldestKey !== undefined) {
            const oldest = svgAssetCache.get(oldestKey);
            if (oldest) URL.revokeObjectURL(oldest.url);
            svgAssetCache.delete(oldestKey);
        }
    }
    const asset = { blob, url };
    svgAssetCache.set(svg, asset);
    return asset;
}

async function renderPngBlob(src: string): Promise<Blob> {
    const image = new Image();
    image.src = src;
    await image.decode();
    const w = image.naturalWidth || 2160;
    const h = image.naturalHeight || 2700;
    if (typeof OffscreenCanvas !== 'undefined') {
        const canvas = new OffscreenCanvas(w, h);
        const context = canvas.getContext('2d');
        if (!context) throw new Error();
        context.drawImage(image, 0, 0);
        return canvas.convertToBlob({ type: 'image/png' });
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d');
    if (!context) throw new Error();
    context.drawImage(image, 0, 0);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error();
    return blob;
}

async function savePng(svg: string, src: string, name: string) {
    let pending = pngBlobCache.get(svg);
    if (!pending) {
        pending = renderPngBlob(src).catch(err => {
            pngBlobCache.delete(svg);
            throw err;
        });
        if (pngBlobCache.size >= MAX_PNG_CACHE) {
            const oldest = pngBlobCache.keys().next().value;
            if (oldest !== undefined) pngBlobCache.delete(oldest);
        }
        pngBlobCache.set(svg, pending);
    }
    const blob = await pending;
    downloadBlob(blob, name);
}

interface IndexedRepoYears {
    validCount: number;
    years: number[];
    authors: string[];
    byYear: Map<number, { all: number[]; byAuthor: Map<string, number[]> }>;
}

const EMPTY_INDEX: IndexedRepoYears = { validCount: 0, years: [], authors: [], byYear: new Map() };

function indexRepoByYear(graph: RepoGraph | null): IndexedRepoYears {
    if (!graph) return EMPTY_INDEX;
    const byYear = new Map<number, { all: number[]; byAuthor: Map<string, number[]> }>();
    let validCount = 0;
    for (const c of graph.commits.values()) {
        if (c.dateClamped || !Number.isFinite(c.authoredAt)) continue;
        validCount++;
        const yr = new Date(c.authoredAt).getUTCFullYear();
        if (!Number.isFinite(yr)) continue;
        let bucket = byYear.get(yr);
        if (!bucket) {
            bucket = { all: [], byAuthor: new Map() };
            byYear.set(yr, bucket);
        }
        bucket.all.push(c.authoredAt);
        let authorList = bucket.byAuthor.get(c.authorName);
        if (!authorList) {
            authorList = [];
            bucket.byAuthor.set(c.authorName, authorList);
        }
        authorList.push(c.authoredAt);
    }
    const years = Array.from(byYear.keys()).sort((a, b) => b - a);
    const authors = Array.from(graph.metrics.authorCommits.keys()).sort();
    return { validCount, years, authors, byYear };
}

export function Wrapped() {
    const graph = useGraphStore(s => s.graph);
    const profile = useGraphStore(s => s.profile);
    const active = useGraphStore(s => s.viewMode === 'wrapped');
    if (!active || (!graph && !profile)) return null;
    return <section className="wrap" aria-label="Git Wrapped">
        <Review graph={graph} profile={profile} />
    </section>;
}

function Review({ graph, profile }: { graph: RepoGraph | null; profile: Profile | null }) {
    const demo = useGraphStore(s => s.currentDemo);
    const provider = useGraphStore(s => s.currentRepoProvider);
    const hasMore = useGraphStore(s => s.hasMoreCommits);
    const cutoff = useGraphStore(s => s.moment);
    const [ink, setInk] = useState<YearInk>('Eclipse');
    const [art, setArt] = useState(false);
    const [retry, setRetry] = useState(0);
    const [author, setAuthor] = useState('');
    const repoIndex = useMemo(() => indexRepoByYear(graph), [graph]);
    const years = profile ? profileYears : repoIndex.years;
    const [choice, setChoice] = useState<number | null>(null);
    const year = choice ?? profile?.year ?? (demo === 'showcase' && years.includes(2022) ? 2022 : years[0]);
    const authors = repoIndex.authors;
    const cacheKey = profile && year ? `${profile.login.toLowerCase()}:${year}` : '';
    const [searchState, setSearchState] = useState<{ key: string; result: ProfileYear } | null>(null);
    const [error, setError] = useState('');
    const [extending, setExtending] = useState(false);
    const [extendProgress, setExtendProgress] = useState<{ commits: number; requests: number; maxRequests: number } | null>(null);
    const extendControllerRef = useRef<AbortController | null>(null);

    const search: ProfileYear | null = !profile || !cacheKey
        ? null
        : searchState?.key === cacheKey
            ? searchState.result
            : (profileCache.get(cacheKey) ?? null);

    useEffect(() => {
        if (!profile || !year || !cacheKey) return;
        if (profileCache.has(cacheKey)) return;

        const controller = new AbortController();
        searchProfile(profile.login, year, controller.signal).then(result => {
            if (!controller.signal.aborted) {
                cacheProfile(cacheKey, result);
                setSearchState({ key: cacheKey, result });
            }
        }).catch(err => {
            if (!controller.signal.aborted) setError(err.message);
        });
        return () => controller.abort();
    }, [profile, year, cacheKey, retry]);

    useEffect(() => () => {
        extendControllerRef.current?.abort();
    }, []);

    const summary = useMemo(() => {
        if (!year || (profile && !search)) return null;
        if (search) return summarizeYear(year, search.dates);
        const bucket = repoIndex.byYear.get(year);
        const dates = bucket ? (author ? (bucket.byAuthor.get(author) ?? []) : bucket.all) : [];
        return summarizeYear(year, dates);
    }, [author, profile, repoIndex, search, year]);

    const source: YearSource = profile ? 'Public GitHub' : demo ? 'Sample repo' : provider ? providers[provider] : 'Local repo';
    const warning = search?.warning || graph?.coverageWarning ||
        (graph && graph.commits.size > repoIndex.validCount ? 'Some commits had invalid dates and were skipped.' : '');
    const extendable = Boolean(profile && search && canExtendProfile(search));

    const resetSearch = (bypassCache = true) => {
        extendControllerRef.current?.abort();
        extendControllerRef.current = null;
        setExtending(false);
        setExtendProgress(null);
        if (bypassCache && cacheKey) profileCache.delete(cacheKey);
        setSearchState(null);
        setError('');
        setRetry(n => n + 1);
    };

    const handleExtend = () => {
        if (!profile || !year || !cacheKey || !search || extending) return;
        const controller = new AbortController();
        extendControllerRef.current = controller;
        setExtending(true);
        setExtendProgress({ commits: search.dates.length, requests: 0, maxRequests: EXTENDED_PROFILE_REQUEST_BUDGET });
        extendProfileSearch(profile.login, year, search, controller.signal, {
            maxRequests: EXTENDED_PROFILE_REQUEST_BUDGET,
            onProgress: (info) => {
                if (!controller.signal.aborted) setExtendProgress(info);
            },
        }).then(result => {
            if (!controller.signal.aborted) {
                cacheProfile(cacheKey, result);
                setSearchState({ key: cacheKey, result });
            }
        }).catch(() => {
            // Cancelled or network failure keeps the previous partial results intact.
        }).finally(() => {
            if (extendControllerRef.current === controller) {
                extendControllerRef.current = null;
                setExtending(false);
                setExtendProgress(null);
            }
        });
    };

    const cancelExtend = () => {
        extendControllerRef.current?.abort();
        extendControllerRef.current = null;
        setExtending(false);
        setExtendProgress(null);
    };

    return <div className="wrap__layout">
        <div className="wrap__heading">
            <h1>Git Wrapped</h1>
            <div className="wrap__filters">
                {year && <select aria-label="Review year" value={year} onChange={e => {
                    const nextYear = Number(e.target.value);
                    setChoice(nextYear);
                    extendControllerRef.current?.abort();
                    extendControllerRef.current = null;
                    setExtending(false);
                    setExtendProgress(null);
                    setError('');
                    if (profile) {
                        const nextKey = `${profile.login.toLowerCase()}:${nextYear}`;
                        const cached = profileCache.get(nextKey);
                        if (cached) {
                            setSearchState({ key: nextKey, result: cached });
                            return;
                        }
                    }
                    setSearchState(null);
                    setRetry(n => n + 1);
                }}>
                    {years.map(y => <option key={y}>{y}</option>)}
                </select>}
                {graph && <select aria-label="Author name" value={author} onChange={e => setAuthor(e.target.value)}>
                    <option value="">All authors</option>
                    {authors.map((name, i) => <option key={name} value={name}>
                        {name.includes('@') ? `Author ${i + 1}` : name}
                    </option>)}
                </select>}
            </div>
        </div>
        <div className="wrap__coverage" aria-live="polite">
            {profile ? <p>Public GitHub search across default branches. Each commit counts once, even across forks.</p>
                : <p>{source} · {repoIndex.validCount.toLocaleString()} {repoIndex.validCount === 1 ? 'commit' : 'commits'} loaded{cutoff ? ` through ${cutoff.date}` : ''}. {author ? 'Filtered by author name. Names can overlap.' : 'Includes all authors.'}</p>}
            {warning && <p className="wrap__warning">
                Partial history. {warning}{' '}
                {graph && provider && hasMore && <button type="button" onClick={loadMoreHistory}>Load more history</button>}
                {extendable && !extending && <button type="button" onClick={handleExtend}>Search older dates (up to {EXTENDED_PROFILE_REQUEST_BUDGET} extra requests)</button>}
                {extending && <>
                    <span>Searching older dates ({extendProgress?.requests ?? 0}/{extendProgress?.maxRequests ?? EXTENDED_PROFILE_REQUEST_BUDGET})...</span>{' '}
                    <button type="button" onClick={cancelExtend}>Cancel</button>
                </>}
                {profile && !extending && <> <button type="button" onClick={() => resetSearch(true)}>Retry</button></>}
            </p>}
        </div>
        {error ? <p className="wrap__empty" role="alert">{error} <button type="button" onClick={() => resetSearch(true)}>Retry</button></p>
            : profile && !search ? <p className="wrap__empty" role="status">Searching GitHub for {year}...</p>
            : !summary?.count ? <p className="wrap__empty" role="status">
                {profile ? 'No public commits found. Check the profile or try another year.' : 'No dated commits in this selection. Try another author or year.'}
            </p>
            : <>
                <Highlights key={year + ':' + author} data={summary} repos={search?.repositories} />
                <div className="wrap__tools">
                    <div className="g-seg" role="group" aria-label="Print style">
                        <button aria-pressed={!art} onClick={() => setArt(false)}>Share card</button>
                        <button aria-pressed={art} onClick={() => setArt(true)}>Art print</button>
                    </div>
                    <div className="wrap__inks" role="group" aria-label="Colors">
                        {(Object.keys(inks) as YearInk[]).map(name =>
                            <button key={name} title={name} aria-label={name} aria-pressed={ink === name} onClick={() => setInk(name)}
                                style={{ background: `linear-gradient(120deg, ${inks[name].paper} 40%, ${inks[name].colors[0]} 41% 68%, ${inks[name].colors[3]} 69%)` }} />)}
                    </div>
                </div>
                <Print data={summary} ink={ink} art={art} source={source} singleAuthor={Boolean(profile || author)} partial={Boolean(warning || cutoff)} />
            </>}
    </div>;
}

function Highlights({ data, repos }: { data: YearSummary; repos?: number }) {
    const [month, setMonth] = useState(data.peakMonth);
    const max = data.monthly[data.peakMonth];
    const n = data.monthly[month];
    return <div className="wrap__highlights">
        <p className="wrap__count">{data.count.toLocaleString()} {data.count === 1 ? 'commit' : 'commits'}
            {repos && <span> in {repos} {repos === 1 ? 'repo' : 'repos'}</span>}
        </p>
        <div className="wrap__months" role="group" aria-label="Commits by month">
            {data.monthly.map((total, i) => <button key={i} aria-pressed={i === month} onClick={() => setMonth(i)}
                aria-label={`${months[i]}, ${total} commits`}>
                <i style={{ height: `calc(3px + ${total / max * 83}%)` }} />
                {months[i].slice(0, 1)}
            </button>)}
        </div>
        <p aria-live="polite">{months[month]} · {n} {n === 1 ? 'commit' : 'commits'}{n === max && ' · Peak month'}</p>
        <dl>
            <div><dt>Active days</dt><dd>{data.active}</dd></div>
            <div><dt>Longest streak</dt><dd>{data.streak > 1 && data.streakRange + ' · '}{data.streak} {data.streak === 1 ? 'day' : 'days'}</dd></div>
            <div><dt>{data.tiedPeak ? 'First peak day' : 'Peak day'}</dt><dd>{data.peakDay} · {data.peakCount} {data.peakCount === 1 ? 'commit' : 'commits'}</dd></div>
        </dl>
        <p className="wrap__note">Read clockwise from January. Each dot marks an active day in UTC. More commits push the dot outward.</p>
    </div>;
}

function Print({ data, ink, art, source, singleAuthor, partial }: { data: YearSummary } & PrintOptions) {
    const [failed, setFailed] = useState(false);
    const svg = useMemo(() => yearPrint(data, { ink, art, source, singleAuthor, partial }), [data, ink, art, source, singleAuthor, partial]);
    const asset = useMemo(() => getSvgAsset(svg), [svg]);
    const name = `git-${art ? 'art' : 'wrapped'}-${data.year}`;
    return <>
        <div className="wrap__preview">
            <img width="432" height="540" src={asset.url} alt={`${data.year} ${art ? 'art print' : 'share card'}, ${data.count} commits on ${data.active} days`} />
        </div>
        <div className="wrap__downloads">
            <button className="g-btn g-btn--red" onClick={() => {
                setFailed(false);
                void savePng(svg, asset.url, name + '.png').catch(() => setFailed(true));
            }}>Download PNG</button>
            <button className="g-btn g-btn--line" onClick={() => downloadBlob(asset.blob, name + '.svg')}>Save SVG</button>
            {failed && <p role="alert">PNG export failed. Try SVG.</p>}
        </div>
    </>;
}
