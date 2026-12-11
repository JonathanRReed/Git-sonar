/** Accept a GitHub login or profile, never a repository or a search expression. */
export function githubLogin(input: string): string | null {
    const match = /^(?:@|(?:https?:\/\/)?(?:www\.)?github\.com\/)?([a-z\d](?:-?[a-z\d])*)\/?(?:[?#].*)?$/i.exec(input.trim());
    return match && match[1].length <= 39 ? match[1] : null;
}

export const currentYear = new Date().getUTCFullYear();
export const profileYears = Array.from({ length: currentYear - 2007 }, (_, i) => currentYear - i);

export interface ProfileYear {
    dates: number[];
    repositories: number;
    warning: string;
}

interface SearchHit {
    sha: string;
    author?: { login: string } | null;
    repository?: { id: number; private: boolean };
    commit?: { author?: { date: string } };
}

const unavailable = 'GitHub search stopped. Try again in a minute.';
const rateLimitedMessage = 'GitHub limited this search. Try again in a minute.';
const DAY_MS = 86_400_000;

export const EXTENDED_PROFILE_REQUEST_BUDGET = 24;
const MAX_EXTENDED_REQUEST_BUDGET = 40;

interface DateWindow {
    startDay: number;
    endDay: number;
}

interface ProfileContinuation {
    loginLower: string;
    year: number;
    dates: Map<string, number>;
    repos: Set<number>;
    pendingWindows: DateWindow[];
    hasUnverified: boolean;
    hasIncomplete: boolean;
    dayOverflow: boolean;
}

/** Private continuation metadata for opt-in date-window pagination; never serialized into exports. */
const continuations = new WeakMap<ProfileYear, ProfileContinuation>();

function yearDayCount(year: number): number {
    return Math.round((Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / DAY_MS);
}

function isoDateForDay(year: number, dayIndex: number): string {
    const d = new Date(Date.UTC(year, 0, 1) + dayIndex * DAY_MS);
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${d.getUTCFullYear()}-${mm}-${dd}`;
}

function dayIndexOf(year: number, ms: number): number {
    return Math.floor((ms - Date.UTC(year, 0, 1)) / DAY_MS);
}

/** Build monthly UTC windows covering [0, upToDay], ordered newest-first for stack pop(). */
function buildMonthlyWindowsUpTo(year: number, upToDay: number): DateWindow[] {
    const totalDays = yearDayCount(year);
    const endLimit = Math.max(0, Math.min(totalDays - 1, upToDay));
    const windows: DateWindow[] = [];
    for (let month = 0; month < 12; month++) {
        const startDay = Math.round((Date.UTC(year, month, 1) - Date.UTC(year, 0, 1)) / DAY_MS);
        if (startDay > endLimit) break;
        const nextMonthStart = Math.round((Date.UTC(year, month + 1, 1) - Date.UTC(year, 0, 1)) / DAY_MS);
        const endDay = Math.min(endLimit, nextMonthStart - 1);
        if (startDay <= endDay) {
            windows.push({ startDay, endDay });
        }
    }
    // Stored oldest-first so pop() always processes the newest uncovered month first.
    return windows;
}

interface PageResult {
    ok: true;
    items: SearchHit[];
    totalCount: number;
    incomplete: boolean;
}

interface PageFailure {
    ok: false;
    warning: string;
    rateLimited?: boolean;
}

async function fetchSearchPage(
    login: string,
    startIso: string,
    endIso: string,
    page: number,
    signal: AbortSignal
): Promise<PageResult | PageFailure> {
    const params = new URLSearchParams({
        q: `author:${login} author-date:${startIso}..${endIso}`,
        sort: 'author-date', order: 'desc', per_page: '100', page: String(page),
    });
    try {
        const response = await fetch(`https://api.github.com/search/commits?${params}`, {
            headers: { Accept: 'application/vnd.github+json' },
            credentials: 'omit', referrerPolicy: 'no-referrer', signal,
        });
        if (response.status === 403 || response.status === 429) {
            return { ok: false, warning: rateLimitedMessage, rateLimited: true };
        }
        if (response.status === 422) {
            return { ok: false, warning: 'GitHub could not search this profile. Check the username.' };
        }
        if (!response.ok) throw new Error();
        const result: { items: SearchHit[]; total_count: number; incomplete_results: boolean } = await response.json();
        if (!Array.isArray(result.items) || !Number.isInteger(result.total_count) || result.total_count < 0) throw new Error();
        return {
            ok: true,
            items: result.items,
            totalCount: result.total_count,
            incomplete: result.incomplete_results !== false,
        };
    } catch (error) {
        if (signal.aborted) throw error;
        return { ok: false, warning: unavailable };
    }
}

function ingestHits(
    items: SearchHit[],
    loginLower: string,
    year: number,
    dates: Map<string, number>,
    repos: Set<number>
): { unverified: boolean; oldestMs: number } {
    let unverified = false;
    let oldestMs = Infinity;
    for (const hit of items) {
        const date = new Date(hit?.commit?.author?.date ?? '');
        const ms = date.getTime();
        if (hit?.repository?.private !== false || !Number.isInteger(hit.repository.id) ||
            hit.author?.login?.toLowerCase() !== loginLower || !hit.sha || date.getUTCFullYear() !== year) {
            unverified = true;
            continue;
        }
        repos.add(hit.repository.id);
        dates.set(hit.sha, ms);
        if (ms < oldestMs) oldestMs = ms;
    }
    return { unverified, oldestMs };
}

/** Public default-branch search. Discard identifying fields before returning to the studio. */
export async function searchProfile(login: string, year: number, signal: AbortSignal): Promise<ProfileYear> {
    if (githubLogin(login) !== login || !profileYears.includes(year)) throw new Error('Check the GitHub username and year.');
    const loginLower = login.toLowerCase();
    const dates = new Map<string, number>();
    const repos = new Set<number>();
    let warning = '';
    let hasUnverified = false;
    let hasIncomplete = false;
    let hitCeiling = false;
    let oldestMs = Infinity;
    let seen = 0;

    for (let page = 1; page <= 10; page++) {
        const res = await fetchSearchPage(login, `${year}-01-01`, `${year}-12-31`, page, signal);
        if (!res.ok) {
            warning = res.warning;
            break;
        }
        if (res.incomplete) {
            hasIncomplete = true;
            warning = 'GitHub returned an incomplete search.';
        }
        const ingested = ingestHits(res.items, loginLower, year, dates, repos);
        if (ingested.unverified) {
            hasUnverified = true;
            warning ||= 'Some results could not be verified and were skipped.';
        }
        if (ingested.oldestMs < oldestMs) oldestMs = ingested.oldestMs;
        seen += res.items.length;
        if (seen >= res.totalCount) break;
        if (res.items.length < 100 || page === 10) {
            if (page === 10) {
                hitCeiling = true;
                warning = 'GitHub search stops at the newest 1,000 matches.';
            } else {
                hasIncomplete = true;
                warning = 'GitHub returned an incomplete search.';
            }
            break;
        }
    }

    if (warning && !dates.size) throw new Error(warning);
    const result: ProfileYear = { dates: [...dates.values()], repositories: repos.size, warning };
    if (hitCeiling && Number.isFinite(oldestMs)) {
        const oldestDay = Math.max(0, Math.min(yearDayCount(year) - 1, dayIndexOf(year, oldestMs)));
        continuations.set(result, {
            loginLower,
            year,
            dates,
            repos,
            pendingWindows: buildMonthlyWindowsUpTo(year, oldestDay),
            hasUnverified,
            hasIncomplete,
            dayOverflow: false,
        });
    }
    return result;
}

/** Whether this profile result hit the search cap and can continue with bounded date windows. */
export function canExtendProfile(result: ProfileYear | null | undefined): boolean {
    if (!result) return false;
    const state = continuations.get(result);
    return Boolean(state && state.pendingWindows.length > 0);
}

export interface ExtendProfileOptions {
    maxRequests?: number;
    onProgress?: (progress: { commits: number; requests: number; maxRequests: number }) => void;
}

/**
 * Opt-in bounded date-window pagination for active developers who exceed
 * GitHub's 1,000-match search ceiling. Anonymous, public-only, cancellable,
 * and honest about any remaining partial coverage.
 */
export async function extendProfileSearch(
    login: string,
    year: number,
    previous: ProfileYear,
    signal: AbortSignal,
    options: ExtendProfileOptions = {}
): Promise<ProfileYear> {
    if (githubLogin(login) !== login || !profileYears.includes(year)) throw new Error('Check the GitHub username and year.');
    const prev = continuations.get(previous);
    const loginLower = login.toLowerCase();
    if (!prev || prev.loginLower !== loginLower || prev.year !== year || prev.pendingWindows.length === 0) {
        return previous;
    }

    const maxRequests = Math.max(1, Math.min(MAX_EXTENDED_REQUEST_BUDGET, options.maxRequests ?? EXTENDED_PROFILE_REQUEST_BUDGET));
    const dates = new Map(prev.dates);
    const repos = new Set(prev.repos);
    const pendingWindows = prev.pendingWindows.map((w) => ({ ...w }));
    let hasUnverified = prev.hasUnverified;
    let hasIncomplete = prev.hasIncomplete;
    let dayOverflow = prev.dayOverflow;
    let stopWarning = '';
    let requests = 0;

    while (pendingWindows.length > 0 && requests < maxRequests) {
        const win = pendingWindows.pop()!;
        const startIso = isoDateForDay(year, win.startDay);
        const endIso = isoDateForDay(year, win.endDay);
        let seen = 0;
        let windowOldestMs = Infinity;

        for (let page = 1; page <= 10; page++) {
            if (requests >= maxRequests) {
                const resumeEnd = Number.isFinite(windowOldestMs)
                    ? Math.max(win.startDay, Math.min(win.endDay, dayIndexOf(year, windowOldestMs)))
                    : win.endDay;
                pendingWindows.push({ startDay: win.startDay, endDay: resumeEnd });
                break;
            }
            requests++;
            const res = await fetchSearchPage(login, startIso, endIso, page, signal);
            if (!res.ok) {
                const resumeEnd = Number.isFinite(windowOldestMs)
                    ? Math.max(win.startDay, Math.min(win.endDay, dayIndexOf(year, windowOldestMs)))
                    : win.endDay;
                pendingWindows.push({ startDay: win.startDay, endDay: resumeEnd });
                stopWarning = res.warning;
                break;
            }
            if (res.incomplete) hasIncomplete = true;
            const ingested = ingestHits(res.items, loginLower, year, dates, repos);
            if (ingested.unverified) hasUnverified = true;
            if (ingested.oldestMs < windowOldestMs) windowOldestMs = ingested.oldestMs;
            options.onProgress?.({ commits: dates.size, requests, maxRequests });

            seen += res.items.length;
            if (seen >= res.totalCount) break;
            if (res.items.length === 0) {
                hasIncomplete = true;
                break;
            }

            // If a multi-day window exceeds GitHub's 1,000-match cap, subdivide immediately
            // on page 1 instead of burning 9 more pages on a truncated window.
            if (page === 1 && res.totalCount > 1000 && win.startDay < win.endDay) {
                const remainingEnd = Number.isFinite(windowOldestMs)
                    ? Math.max(win.startDay, Math.min(win.endDay, dayIndexOf(year, windowOldestMs)))
                    : win.endDay;
                if (remainingEnd > win.startDay) {
                    const mid = Math.floor((win.startDay + remainingEnd) / 2);
                    pendingWindows.push({ startDay: win.startDay, endDay: mid });
                    pendingWindows.push({ startDay: mid + 1, endDay: remainingEnd });
                } else {
                    pendingWindows.push({ startDay: win.startDay, endDay: win.startDay });
                }
                break;
            }

            if (res.items.length < 100) {
                hasIncomplete = true;
                break;
            }
            if (page === 10) {
                dayOverflow = true;
                break;
            }
        }

        if (stopWarning) break;
    }

    let warning = '';
    if (stopWarning) {
        warning = stopWarning;
    } else if (pendingWindows.length > 0) {
        warning = `Stopped after ${maxRequests} extra requests. Older dates may be missing.`;
    } else if (dayOverflow) {
        warning = 'A single day exceeded GitHub’s 1,000-match limit. Some commits may be missing.';
    } else if (hasIncomplete) {
        warning = 'GitHub returned an incomplete search.';
    } else if (hasUnverified) {
        warning = 'Some results could not be verified and were skipped.';
    }

    const result: ProfileYear = { dates: [...dates.values()], repositories: repos.size, warning };
    if (pendingWindows.length > 0) {
        continuations.set(result, {
            loginLower,
            year,
            dates,
            repos,
            pendingWindows,
            hasUnverified,
            hasIncomplete,
            dayOverflow,
        });
    }
    return result;
}
