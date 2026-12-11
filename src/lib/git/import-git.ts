import type { CommitNode, RepoGraph } from './types';
import { buildRepoGraph } from './graph';
import { unzlibSync, inflateSync, unzipSync } from 'fflate';
import { debugLog, debugWarn, debugError } from '@lib/utils/debug';

function parseGitHubUrl(url: string): { owner: string; repo: string } | null {
    const patterns = [
        /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/|$)/i,
        /^([^/]+)\/([^/]+)$/,
    ];
    for (const pattern of patterns) {
        const match = url.match(pattern);
        if (match) {
            return { owner: match[1], repo: match[2].replace(/\.git$/, '') };
        }
    }
    return null;
}

/**
 * Parse a GitLab repository URL/path and return the full namespace path.
 * Supports paths like `group/repo` and `group/subgroup/repo`.
 */
export function parseGitLabProjectPath(urlOrPath: string): string | null {
    const input = urlOrPath.trim();
    if (!input) return null;

    const sshPrefix = 'git@gitlab.com:';
    let rawPath = input;

    try {
        if (/^https?:\/\//i.test(input)) {
            const parsed = new URL(input);
            if (parsed.hostname.toLowerCase() !== 'gitlab.com') return null;
            rawPath = parsed.pathname;
        } else if (input.toLowerCase().startsWith('gitlab.com/')) {
            rawPath = input.slice('gitlab.com/'.length);
        } else if (input.toLowerCase().startsWith(sshPrefix)) {
            rawPath = input.slice(sshPrefix.length);
        }
    } catch {
        return null;
    }

    const normalizedPath = rawPath
        .replace(/^\/+|\/+$/g, '')
        .replace(/\.git$/i, '');

    if (!normalizedPath) return null;

    const segments = normalizedPath.split('/').filter(Boolean);
    if (segments.length < 2) return null;

    return segments.join('/');
}

function parseBitbucketUrl(url: string): { owner: string; repo: string } | null {
    const patterns = [
        /bitbucket\.org\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/|$)/i,
        /^([^/]+)\/([^/]+)$/,
    ];
    for (const pattern of patterns) {
        const match = url.match(pattern);
        if (match) {
            return { owner: match[1], repo: match[2].replace(/\.git$/, '') };
        }
    }
    return null;
}

export interface GitRepoImportOptions {
    /** Maximum number of commits to fetch (default: 1000) */
    maxCommits?: number;
    onProgress?: (loaded: number, total: number | null) => void;
    /** Optional auth token (for rate limits/private repos) */
    authToken?: string;
    /** Only take history up to this moment (Unix ms): the repo as it stood then. */
    until?: number;
    /** Previously loaded graph to extend incrementally instead of refetching from page 1. */
    existingGraph?: RepoGraph;
}

const textDecoder = new TextDecoder();

function buildRefsBySha(refs: Map<string, string>): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const [name, sha] of refs) {
        const list = map.get(sha);
        if (list) list.push(name);
        else map.set(sha, [name]);
    }
    return map;
}

/** Find a missing ancestor SHA from an existing graph so pagination can resume without refetching loaded pages. */
function findResumeSha(graph: RepoGraph): string | null {
    const seen = new Set<string>();
    let cursor: string | undefined = graph.defaultHead;
    while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const node = graph.commits.get(cursor);
        if (!node) return cursor;
        if (node.parents.length === 0) break;
        cursor = node.parents[0];
    }
    // Fallback: scan oldest-first for any commit whose parent is missing from the loaded graph.
    for (const id of graph.topoOrder) {
        const node = graph.commits.get(id);
        if (!node) continue;
        for (const p of node.parents) {
            if (!graph.commits.has(p)) return p;
        }
    }
    return null;
}

function inferDefaultBranch(graph: RepoGraph): string {
    for (const [name, sha] of graph.heads) {
        if (sha === graph.defaultHead) return name;
    }
    if (graph.heads.has('main')) return 'main';
    if (graph.heads.has('master')) return 'master';
    return graph.heads.keys().next().value ?? 'main';
}

/**
 * When a history is cut off at an earlier moment, today's branch heads no
 * longer exist in it. Drop those and point the default branch at the newest
 * commit that does.
 */
function refsAsOf(refs: Map<string, string>, commits: Map<string, CommitNode>, defaultBranch: string, newest: string | null): void {
    for (const [name, sha] of refs) {
        if (!commits.has(sha)) refs.delete(name);
    }
    if (!refs.has(defaultBranch) && newest && commits.has(newest)) refs.set(defaultBranch, newest);
}

function createGitHubHeaders(authToken?: string) {
    const headers: Record<string, string> = { 'Accept': 'application/vnd.github+json' };
    if (authToken) headers.Authorization = `token ${authToken}`;
    return headers;
}

function createGitLabHeaders(authToken?: string) {
    const headers: Record<string, string> = { 'Accept': 'application/json' };
    if (authToken) headers['PRIVATE-TOKEN'] = authToken;
    return headers;
}

function createBitbucketHeaders(authToken?: string) {
    const headers: Record<string, string> = { 'Accept': 'application/json' };
    if (authToken) headers.Authorization = `Basic ${btoa(authToken)}`;
    return headers;
}

/**
 * Import a public GitHub repository using the GitHub REST API.
 * This is the most reliable method for public repos.
 */
export async function parseGitHubRepo(
    urlOrPath: string, 
    options: GitRepoImportOptions = {}
): Promise<RepoGraph> {
    const { maxCommits = 1000, onProgress, authToken, until, existingGraph } = options;
    const untilParam = until ? `&until=${encodeURIComponent(new Date(until).toISOString())}` : '';
    let newestSha: string | null = existingGraph?.defaultHead || null;
    const parsed = parseGitHubUrl(urlOrPath);
    if (!parsed) {
        throw new Error('Invalid GitHub URL. Use format: https://github.com/owner/repo or owner/repo');
    }

    const { owner, repo } = parsed;
    const commits = new Map<string, CommitNode>();
    const refs = new Map<string, string>();

    try {
        const headers = createGitHubHeaders(authToken);
        let defaultBranch = 'main';
        let shaParam = '';

        if (existingGraph && existingGraph.commits.size > 0) {
            for (const [id, commit] of existingGraph.commits) commits.set(id, commit);
            for (const [name, sha] of existingGraph.heads) refs.set(name, sha);
            defaultBranch = inferDefaultBranch(existingGraph);
            const resumeSha = findResumeSha(existingGraph);
            if (!resumeSha || commits.size >= maxCommits) {
                const graph = buildRepoGraph(commits, refs, defaultBranch);
                if (commits.size >= maxCommits && resumeSha) {
                    graph.coverageWarning = 'The import reached its limit. Older commits may be missing.';
                }
                return graph;
            }
            shaParam = `&sha=${encodeURIComponent(resumeSha)}`;
        } else {
            const repoInfoRes = await fetch(
                `https://api.github.com/repos/${owner}/${repo}`,
                { headers }
            );

            if (!repoInfoRes.ok) {
                if (repoInfoRes.status === 401) {
                    throw new Error('GitHub authentication failed. Check your access token.');
                }
                if (repoInfoRes.status === 404) {
                    throw new Error(`Repository not found: ${owner}/${repo}. Make sure it exists and is public.`);
                }
                if (repoInfoRes.status === 403) {
                    throw new Error('GitHub API rate limit exceeded or access denied. Try again later or provide a token.');
                }
                throw new Error(`Failed to fetch repository: ${repoInfoRes.statusText}`);
            }

            const repoInfo = await repoInfoRes.json() as { default_branch?: string };
            const defaultBranchFromApi = repoInfo.default_branch ?? null;

            const branchesRes = await fetch(
                `https://api.github.com/repos/${owner}/${repo}/branches?per_page=100`,
                { headers }
            );

            if (!branchesRes.ok) {
                if (branchesRes.status === 401) {
                    throw new Error('GitHub authentication failed. Check your access token.');
                }
                if (branchesRes.status === 404) {
                    throw new Error(`Repository not found: ${owner}/${repo}. Make sure it exists and is public.`);
                }
                if (branchesRes.status === 403) {
                    throw new Error('GitHub API rate limit exceeded or access denied. Try again later or provide a token.');
                }
                throw new Error(`Failed to fetch branches: ${branchesRes.statusText}`);
            }

            const branches = await branchesRes.json() as Array<{ name: string; commit: { sha: string } }>;
            defaultBranch = defaultBranchFromApi ?? 'main';

            for (const branch of branches) {
                refs.set(branch.name, branch.commit.sha);
                if (!defaultBranchFromApi && (branch.name === 'main' || branch.name === 'master')) {
                    defaultBranch = branch.name;
                }
            }
        }

        const refsBySha = buildRefsBySha(refs);
        let interrupted = false;
        let page = 1;
        const perPage = 100;
        const remaining = maxCommits === Infinity ? Infinity : Math.max(0, maxCommits - commits.size);
        const maxPages = remaining === Infinity ? 1000 : Math.ceil(remaining / perPage);

        while (page <= maxPages && commits.size < maxCommits) {
            const commitsRes = await fetch(
                `https://api.github.com/repos/${owner}/${repo}/commits?per_page=${perPage}&page=${page}${shaParam}${untilParam}`,
                { headers }
            );

            if (!commitsRes.ok) {
                if (page === 1 && commits.size === 0) {
                    if (commitsRes.status === 401) {
                        throw new Error('GitHub authentication failed. Check your access token.');
                    }
                    if (commitsRes.status === 403) {
                        throw new Error('GitHub API rate limit exceeded or access denied. Try again later or provide a token.');
                    }
                    throw new Error(`Failed to fetch commits: ${commitsRes.statusText}`);
                }
                interrupted = true;
                break;
            }

            const pageCommits = await commitsRes.json() as Array<{
                sha: string;
                commit: {
                    author: { name: string; date: string };
                    message: string;
                };
                parents: Array<{ sha: string }>;
            }>;

            if (pageCommits.length === 0) break;
            if (page === 1 && !newestSha) newestSha = pageCommits[0].sha;

            let addedOnPage = 0;
            for (const commit of pageCommits) {
                if (commits.has(commit.sha)) continue;
                if (commits.size >= maxCommits) break;

                const branchHints = refsBySha.get(commit.sha);

                commits.set(commit.sha, {
                    id: commit.sha,
                    parents: commit.parents.map(p => p.sha),
                    authorName: commit.commit.author.name,
                    authoredAt: new Date(commit.commit.author.date).getTime(),
                    messageSubject: commit.commit.message.split('\n')[0],
                    branchHints: branchHints ? [...branchHints] : undefined,
                });
                addedOnPage++;
            }

            if (onProgress) {
                onProgress(commits.size, null);
            }

            if (commits.size >= maxCommits) break;
            if (pageCommits.length < perPage || (shaParam && addedOnPage === 0)) break;
            page++;
        }

        if (commits.size === 0) {
            throw new Error(until ? 'No commits on or before that date. Pick a later day.' : 'No commits found in repository');
        }

        if (until) {
            refsAsOf(refs, commits, defaultBranch, newestSha);
        } else if (authToken) {
            await addGitHubLineCounts(owner, repo, defaultBranch, authToken, commits);
        }

        const graph = buildRepoGraph(commits, refs, defaultBranch);
        if (interrupted) graph.coverageWarning = 'The provider stopped returning pages. Try importing again later.';
        else if (commits.size >= maxCommits) graph.coverageWarning = 'The import reached its limit. Older commits may be missing.';
        return graph;
    } catch (err) {
        if (err instanceof TypeError && err.message.includes('fetch')) {
            throw new Error('Network error. Please check your connection and try again.', { cause: err });
        }
        throw err;
    }
}

/**
 * Fill in lines added/removed for commits already fetched over REST.
 *
 * The REST commit list carries no line counts and asking per commit would burn
 * the rate limit, but GraphQL returns them 100 at a time. GraphQL needs a
 * token, so this only runs when one was supplied. It is strictly best-effort:
 * any failure leaves the commits as they were and the import still succeeds.
 */
async function addGitHubLineCounts(
    owner: string,
    repo: string,
    branch: string,
    authToken: string,
    commits: Map<string, CommitNode>
): Promise<void> {
    const query = `query($owner: String!, $repo: String!, $branch: String!, $after: String) {
  repository(owner: $owner, name: $repo) {
    object(expression: $branch) {
      ... on Commit {
        history(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { oid additions deletions }
        }
      }
    }
  }
}`;
    try {
        let after: string | null = null;
        const maxPages = Math.ceil(commits.size / 100) + 1;
        for (let page = 0; page < maxPages; page++) {
            const res: Response = await fetch('https://api.github.com/graphql', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `bearer ${authToken}` },
                body: JSON.stringify({ query, variables: { owner, repo, branch, after } }),
            });
            if (!res.ok) return;
            const body = (await res.json()) as {
                data?: {
                    repository?: {
                        object?: {
                            history?: {
                                pageInfo: { hasNextPage: boolean; endCursor: string | null };
                                nodes: Array<{ oid: string; additions: number; deletions: number }>;
                            };
                        } | null;
                    } | null;
                };
            };
            const history = body.data?.repository?.object?.history;
            if (!history) return;
            for (const node of history.nodes) {
                const commit = commits.get(node.oid);
                if (commit) commit.stats = { additions: node.additions, deletions: node.deletions };
            }
            if (!history.pageInfo.hasNextPage || !history.pageInfo.endCursor) return;
            after = history.pageInfo.endCursor;
        }
    } catch {
        // Line counts are a bonus; the history itself is already loaded.
    }
}

export async function parseBitbucketRepo(
    urlOrPath: string,
    options: GitRepoImportOptions = {}
): Promise<RepoGraph> {
    const { maxCommits = 1000, onProgress, authToken, until, existingGraph } = options;
    const parsed = parseBitbucketUrl(urlOrPath);
    if (!parsed) {
        throw new Error('Invalid Bitbucket URL. Use format: https://bitbucket.org/owner/repo or owner/repo');
    }

    const { owner, repo } = parsed;
    const commits = new Map<string, CommitNode>();
    const refs = new Map<string, string>();
    const headers = createBitbucketHeaders(authToken);

    try {
        let defaultBranch = 'main';
        let newestHash: string | null = existingGraph?.defaultHead || null;
        let nextUrl: string | null = `https://api.bitbucket.org/2.0/repositories/${owner}/${repo}/commits?pagelen=100`;
        let skipBranchFetch = false;

        if (existingGraph && existingGraph.commits.size > 0) {
            for (const [id, commit] of existingGraph.commits) commits.set(id, commit);
            for (const [name, sha] of existingGraph.heads) refs.set(name, sha);
            defaultBranch = inferDefaultBranch(existingGraph);
            skipBranchFetch = refs.size > 0;
            const resumeSha = findResumeSha(existingGraph);
            if (!resumeSha || commits.size >= maxCommits) {
                const graph = buildRepoGraph(commits, refs, defaultBranch);
                if (commits.size >= maxCommits && resumeSha) {
                    graph.coverageWarning = 'The import reached its limit. Older commits may be missing.';
                }
                return graph;
            }
            nextUrl = `https://api.bitbucket.org/2.0/repositories/${owner}/${repo}/commits/${encodeURIComponent(resumeSha)}?pagelen=100`;
        } else {
            const repoInfoRes = await fetch(
                `https://api.bitbucket.org/2.0/repositories/${owner}/${repo}`,
                { headers }
            );

            if (!repoInfoRes.ok) {
                if (repoInfoRes.status === 401 || repoInfoRes.status === 403) {
                    throw new Error('Bitbucket authentication failed or access denied. Check your username/app password.');
                }
                if (repoInfoRes.status === 404) {
                    throw new Error(`Repository not found: ${owner}/${repo}`);
                }
                throw new Error(`Failed to fetch repository: ${repoInfoRes.statusText}`);
            }

            const repoInfo = await repoInfoRes.json() as { mainbranch?: { name?: string } };
            defaultBranch = repoInfo.mainbranch?.name ?? 'main';
        }

        // Fetch commits with pagination. Bitbucket can't be asked for history
        // as of a date, so newer commits are skipped here and paging carries
        // on until enough older ones turn up.
        while (nextUrl && commits.size < maxCommits) {
            const commitsRes = await fetch(nextUrl, { headers });
            if (!commitsRes.ok) {
                if (commits.size > 0) break;
                if (commitsRes.status === 401 || commitsRes.status === 403) {
                    throw new Error('Bitbucket authentication failed or access denied. Check your username/app password.');
                }
                throw new Error(`Failed to fetch commits: ${commitsRes.statusText}`);
            }

            const data = await commitsRes.json() as { values: Array<{
                hash: string;
                date: string;
                message: string;
                parents: Array<{ hash: string }>;
                author: { raw: string };
            }>; next?: string };

            for (const commit of data.values) {
                if (commits.has(commit.hash)) continue;
                if (commits.size >= maxCommits) break;
                const authoredAt = new Date(commit.date).getTime();
                if (until && authoredAt > until) continue;
                newestHash ??= commit.hash;

                const authorName = commit.author.raw.split('<')[0].trim();
                commits.set(commit.hash, {
                    id: commit.hash,
                    parents: commit.parents.map(p => p.hash),
                    authorName,
                    authoredAt,
                    messageSubject: commit.message.split('\n')[0],
                });
            }

            if (onProgress) {
                onProgress(commits.size, null);
            }

            nextUrl = data.next ?? null;
        }

        if (!skipBranchFetch) {
            const branchesRes = await fetch(
                `https://api.bitbucket.org/2.0/repositories/${owner}/${repo}/refs/branches?pagelen=100`,
                { headers }
            );

            if (branchesRes.ok) {
                const branchesData = await branchesRes.json() as { values: Array<{ name: string; target: { hash: string } }> };
                for (const branch of branchesData.values) {
                    refs.set(branch.name, branch.target.hash);
                }
            }
        }

        if (commits.size === 0) {
            throw new Error(until ? 'No commits on or before that date. Pick a later day.' : 'No commits found in repository');
        }

        if (until) {
            // A parent can carry a later date than its child (rebases, clock
            // skew); cut those links so nothing points outside the snapshot.
            for (const [id, commit] of commits) {
                if (commit.parents.some((p) => !commits.has(p))) {
                    commits.set(id, { ...commit, parents: commit.parents.filter((p) => commits.has(p)) });
                }
            }
            refsAsOf(refs, commits, defaultBranch, newestHash);
        }

        const graph = buildRepoGraph(commits, refs, defaultBranch);
        if (commits.size >= maxCommits) graph.coverageWarning = 'The import reached its limit. Older commits may be missing.';
        return graph;
    } catch (err) {
        if (err instanceof TypeError && err.message.includes('fetch')) {
            throw new Error('Network error. Please check your connection and try again.', { cause: err });
        }
        throw err;
    }
}

/**
 * Parse a ZIP file containing a .git directory.
 */
export async function parseGitLabRepo(
    urlOrPath: string,
    options: GitRepoImportOptions = {}
): Promise<RepoGraph> {
    const { maxCommits = 1000, onProgress, authToken, until, existingGraph } = options;
    const untilParam = until ? `&until=${encodeURIComponent(new Date(until).toISOString())}` : '';
    let newestId: string | null = existingGraph?.defaultHead || null;
    const projectPath = parseGitLabProjectPath(urlOrPath);
    if (!projectPath) {
        throw new Error('Invalid GitLab URL. Use format: https://gitlab.com/group/repo, https://gitlab.com/group/subgroup/repo, or group/subgroup/repo');
    }
    const commits = new Map<string, CommitNode>();
    const refs = new Map<string, string>();
    const encodedProjectPath = encodeURIComponent(projectPath);
    const headers = createGitLabHeaders(authToken);

    try {
        let defaultBranch = 'main';
        let page = 1;
        const perPage = 100;
        let skipBranchFetch = false;

        if (existingGraph && existingGraph.commits.size > 0) {
            for (const [id, commit] of existingGraph.commits) commits.set(id, commit);
            for (const [name, sha] of existingGraph.heads) refs.set(name, sha);
            defaultBranch = inferDefaultBranch(existingGraph);
            skipBranchFetch = refs.size > 0;
            if (!findResumeSha(existingGraph) || commits.size >= maxCommits) {
                const graph = buildRepoGraph(commits, refs, defaultBranch);
                if (commits.size >= maxCommits) {
                    graph.coverageWarning = 'The import reached its limit. Older commits may be missing.';
                }
                return graph;
            }
            page = Math.floor(commits.size / perPage) + 1;
        } else {
            const repoInfoRes = await fetch(
                `https://gitlab.com/api/v4/projects/${encodedProjectPath}`,
                { headers }
            );

            if (!repoInfoRes.ok) {
                if (repoInfoRes.status === 401 || repoInfoRes.status === 403) {
                    throw new Error('GitLab authentication failed or access denied. Check your access token.');
                }
                if (repoInfoRes.status === 404) {
                    throw new Error(`Repository not found: ${projectPath}`);
                }
                throw new Error(`Failed to fetch repository: ${repoInfoRes.statusText}`);
            }

            const repoInfo = await repoInfoRes.json() as { default_branch?: string };
            defaultBranch = repoInfo.default_branch ?? 'main';
        }

        let interrupted = false;
        const maxPages = maxCommits === Infinity ? 1000 : Math.ceil(maxCommits / perPage);

        while (page <= maxPages && commits.size < maxCommits) {
            const commitsRes = await fetch(
                `https://gitlab.com/api/v4/projects/${encodedProjectPath}/repository/commits?per_page=${perPage}&page=${page}&with_stats=true${untilParam}`,
                { headers }
            );

            if (!commitsRes.ok) {
                if (page === 1 && commits.size === 0) {
                    if (commitsRes.status === 401 || commitsRes.status === 403) {
                        throw new Error('GitLab authentication failed or access denied. Check your access token.');
                    }
                    throw new Error(`Failed to fetch commits: ${commitsRes.statusText}`);
                }
                interrupted = true;
                break;
            }

            const pageCommits = await commitsRes.json() as Array<{
                id: string;
                title: string;
                author_name: string;
                author_email: string;
                created_at: string;
                parent_ids: string[];
                message: string;
                stats?: { additions?: number; deletions?: number };
            }>;

            if (page === 1 && !newestId && pageCommits.length > 0) newestId = pageCommits[0].id;

            for (const commit of pageCommits) {
                if (commits.has(commit.id)) continue;
                if (commits.size >= maxCommits) break;

                commits.set(commit.id, {
                    id: commit.id,
                    parents: commit.parent_ids,
                    authorName: commit.author_name,
                    authoredAt: new Date(commit.created_at).getTime(),
                    messageSubject: commit.message.split('\n')[0],
                    stats: commit.stats
                        ? { additions: commit.stats.additions ?? 0, deletions: commit.stats.deletions ?? 0 }
                        : undefined,
                });
            }

            if (onProgress) {
                onProgress(commits.size, null);
            }

            if (commits.size >= maxCommits) break;
            if (pageCommits.length < perPage) break;
            page++;
        }

        if (!skipBranchFetch) {
            const branchesRes = await fetch(
                `https://gitlab.com/api/v4/projects/${encodedProjectPath}/repository/branches?per_page=100`,
                { headers }
            );

            if (branchesRes.ok) {
                const branches = await branchesRes.json() as Array<{ name: string; commit: { id: string } }>;
                for (const branch of branches) {
                    refs.set(branch.name, branch.commit.id);
                }
            }
        }

        if (commits.size === 0) {
            throw new Error(until ? 'No commits on or before that date. Pick a later day.' : 'No commits found in repository');
        }

        if (until) refsAsOf(refs, commits, defaultBranch, newestId);

        const graph = buildRepoGraph(commits, refs, defaultBranch);
        if (interrupted) graph.coverageWarning = 'The provider stopped returning pages. Try importing again later.';
        else if (commits.size >= maxCommits) graph.coverageWarning = 'The import reached its limit. Older commits may be missing.';
        return graph;
    } catch (err) {
        if (err instanceof TypeError && err.message.includes('fetch')) {
            throw new Error('Network error. Please check your connection and try again.', { cause: err });
        }
        throw err;
    }
}

export async function parseGitZip(zipFile: File): Promise<RepoGraph> {
    const buffer = await zipFile.arrayBuffer();
    const files = unzipSync(new Uint8Array(buffer));

    const fs = createMemoryFS();

    for (const [path, content] of Object.entries(files)) {
        const entryPath = path.replace(/\\/g, '/').replace(/^\.\/+/, '');
        if (!entryPath || entryPath.startsWith('__MACOSX/')) continue;

        // Skip directories (content is empty Uint8Array for dirs)
        if (content.length === 0 && entryPath.endsWith('/')) continue;

        let normalizedPath = entryPath.replace(/\/+/g, '/');
        if (!normalizedPath.startsWith('.git') && !normalizedPath.startsWith('/.git')) {
            const gitIdx = normalizedPath.indexOf('.git');
            if (gitIdx !== -1) {
                normalizedPath = normalizedPath.slice(gitIdx);
            } else {
                normalizedPath = '.git/' + normalizedPath;
            }
        }

        await fs.writeFile(normalizedPath, content);
    }

    return parseFromFS(fs, '.');
}

export interface GitFolderEntry {
    /** Path as the browser reports it, e.g. "my-repo/.git/HEAD". */
    path: string;
    read: () => Promise<ArrayBuffer>;
}

/** The parts of .git that history parsing reads; everything else is skipped. */
const GIT_DIR_NEEDED = /^\.git\/(HEAD$|packed-refs$|refs\/|objects\/)/;

/** Where the ".git/" segment starts in a path, or -1. */
function gitDirOffset(path: string): number {
    if (path.startsWith('.git/')) return 0;
    const idx = path.indexOf('/.git/');
    return idx === -1 ? -1 : idx + 1;
}

/**
 * Parse a repository straight from a folder the user picked (no zip needed).
 * Only the outermost .git is read, and only its refs and objects, so source
 * files, nested repos and submodules are never touched.
 */
export async function parseGitFolder(entries: GitFolderEntry[]): Promise<RepoGraph> {
    const candidates = entries
        .map((entry) => {
            const path = entry.path.replace(/\\/g, '/').replace(/^\.\/+/, '');
            return { entry, path, offset: gitDirOffset(path) };
        })
        .filter((c) => c.offset !== -1);

    if (candidates.length === 0) {
        throw new Error('No .git folder found there. Pick the project folder that contains .git.');
    }

    const outermost = candidates.reduce((min, c) => Math.min(min, c.offset), Infinity);
    const prefix = candidates.find((c) => c.offset === outermost)!.path.slice(0, outermost);
    const fs = createMemoryFS();

    const needed = candidates.filter(
        ({ path, offset }) => offset === outermost && path.startsWith(prefix) && GIT_DIR_NEEDED.test(path.slice(offset))
    );
    const BATCH = 16;
    for (let i = 0; i < needed.length; i += BATCH) {
        const chunk = needed.slice(i, i + BATCH);
        const buffers = await Promise.all(chunk.map(({ entry }) => entry.read()));
        for (let k = 0; k < chunk.length; k++) {
            await fs.writeFile(chunk[k].path.slice(chunk[k].offset), new Uint8Array(buffers[k]));
        }
    }

    return parseFromFS(fs, '.');
}

async function parseFromFS(fs: MemoryFS, _dir: string): Promise<RepoGraph> {
    const commits = new Map<string, CommitNode>();
    const refs = new Map<string, string>();
    const packedRefs = new Map<string, string>();

    const packIndex = await loadPackIndex(fs);

    const headInfo = await readHeadInfo(fs);

    const packedText = await readTextFile(fs, '.git/packed-refs');
    if (packedText) {
        for (const [ref, sha] of parsePackedRefs(packedText)) {
            packedRefs.set(ref, sha);
            if (ref.startsWith('refs/heads/')) {
                refs.set(ref.replace('refs/heads/', ''), sha);
            }
        }
    }

    const looseRefs = await readLooseRefs(fs);
    for (const [name, sha] of looseRefs) {
        refs.set(name, sha);
    }

    if (headInfo && headInfo.ref && !headInfo.sha) {
        const looseSha = await readTextFile(fs, `.git/${headInfo.ref}`);
        headInfo.sha = looseSha?.trim() || packedRefs.get(headInfo.ref) || null;
    }

    if (refs.size === 0 && headInfo?.sha) {
        refs.set('HEAD', headInfo.sha);
    }

    if (refs.size === 0 && !headInfo) {
        const gitFile = await readTextFile(fs, '.git');
        if (gitFile?.trim().startsWith('gitdir:')) {
            const gitDir = gitFile.trim().replace(/^gitdir:\s*/, '');
            throw new Error(`This ZIP contains a .git file (worktree). Run "git rev-parse --git-dir" in your repo and zip that directory instead (gitdir: ${gitDir}).`);
        }
        throw new Error('No .git/HEAD found. Your ZIP likely excluded hidden .git files. Create the ZIP with "zip -r git-export.zip .git".');
    }

    let defaultBranch = 'main';
    if (headInfo?.ref?.startsWith('refs/heads/')) {
        const headBranch = headInfo.ref.replace('refs/heads/', '');
        if (refs.has(headBranch)) {
            defaultBranch = headBranch;
        }
    } else {
        if (refs.has('main')) defaultBranch = 'main';
        else if (refs.has('master')) defaultBranch = 'master';
        else defaultBranch = Array.from(refs.keys())[0] || 'main';
    }

    const defaultRef = refs.get(defaultBranch) || Array.from(refs.values())[0];
    if (!defaultRef) {
        throw new Error('No commits found in repository');
    }

    const refsBySha = buildRefsBySha(refs);
    const visited = new Set<string>();
    const toVisit: string[] = Array.from(refs.values());
    const failedReads: string[] = [];

    while (toVisit.length > 0) {
        const oid = toVisit.pop()!;
        if (visited.has(oid)) continue;
        visited.add(oid);

        try {
            const commitData = await readGitObject(fs, oid, packIndex);
            if (!commitData) {
                failedReads.push(oid);
                continue;
            }
            if (commitData.type !== 'commit') continue;

            const parsed = parseCommitObject(commitData.data);
            if (!parsed) continue;

            const branchHints = refsBySha.get(oid);

            const node: CommitNode = {
                id: oid,
                parents: parsed.parents,
                authorName: parsed.authorName,
                authoredAt: parsed.authoredAt,
                messageSubject: parsed.message.split('\n')[0],
                branchHints: branchHints ? [...branchHints] : undefined,
            };

            commits.set(oid, node);

            for (const parent of parsed.parents) {
                if (!visited.has(parent)) {
                    toVisit.push(parent);
                }
            }
        } catch {
            failedReads.push(oid);
        }
    }

    if (failedReads.length > 0) {
        debugWarn('Git Import', `Could not read ${failedReads.length} objects:`, failedReads.slice(0, 5));
        debugWarn('Git Import', `Pack index has ${packIndex?.totalObjects || 0} objects`);
    }

    if (commits.size === 0) {
        throw new Error('No commits could be read from repository. Make sure your ZIP includes .git/objects.');
    }

    const graph = buildRepoGraph(commits, refs, defaultBranch);
    if (failedReads.length) graph.coverageWarning = 'Some Git objects could not be read.';
    return graph;
}

async function readLooseRefs(fs: MemoryFS): Promise<Map<string, string>> {
    const refs = new Map<string, string>();
    try {
        const heads = await fs.readdir('.git/refs/heads');
        for (const name of heads) {
            const sha = await readTextFile(fs, `.git/refs/heads/${name}`);
            if (sha && /^[0-9a-f]{40}$/i.test(sha.trim())) {
                refs.set(name, sha.trim());
            }
        }
    } catch {
        // No loose refs
    }
    return refs;
}

async function readGitObject(
    fs: MemoryFS,
    oid: string,
    packIndex: PackIndex | null
): Promise<{ type: string; data: Uint8Array } | null> {
    const loosePath = `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;
    try {
        const compressed = await fs.readFile(loosePath);
        // Git loose objects use zlib compression (not raw deflate)
        const decompressed = unzlibSync(compressed);
        
        // Parse object header "type size\0data"
        const nullIdx = decompressed.indexOf(0);
        if (nullIdx === -1) return null;
        
        const header = textDecoder.decode(decompressed.subarray(0, nullIdx));
        const [type] = header.split(' ');
        const data = decompressed.subarray(nullIdx + 1);
        
        return { type, data };
    } catch {
        // Not a loose object, try pack
    }

    if (packIndex) {
        return readPackedObject(fs, oid, packIndex);
    }

    return null;
}

interface PackIndexEntry {
    packPath: string;
    idxData: Uint8Array;
    view: DataView;
    totalObjects: number;
    shaTableStart: number;
    offsetTableStart: number;
    largeOffsetTableStart: number;
    packData?: Uint8Array;
    objectCache: Map<number, { type: string; data: Uint8Array }>;
}

interface PackIndex {
    packs: PackIndexEntry[];
    totalObjects: number;
}

const MAX_PACK_OBJECT_CACHE = 4096;

function hexToBytes20(hex: string, out: Uint8Array): boolean {
    if (hex.length !== 40) return false;
    for (let i = 0; i < 20; i++) {
        const hi = hexNibble(hex.charCodeAt(i * 2));
        const lo = hexNibble(hex.charCodeAt(i * 2 + 1));
        if (hi < 0 || lo < 0) return false;
        out[i] = (hi << 4) | lo;
    }
    return true;
}

function hexNibble(code: number): number {
    if (code >= 48 && code <= 57) return code - 48;
    if (code >= 97 && code <= 102) return code - 87;
    if (code >= 65 && code <= 70) return code - 55;
    return -1;
}

const lookupShaScratch = new Uint8Array(20);

function findOffsetInPackEntry(entry: PackIndexEntry, shaBytes: Uint8Array): number | undefined {
    const firstByte = shaBytes[0];
    let lo = firstByte === 0 ? 0 : entry.view.getUint32(8 + (firstByte - 1) * 4);
    let hi = entry.view.getUint32(8 + firstByte * 4) - 1;
    const { idxData, shaTableStart } = entry;

    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const pos = shaTableStart + mid * 20;
        let cmp = 0;
        for (let k = 0; k < 20; k++) {
            const diff = idxData[pos + k] - shaBytes[k];
            if (diff !== 0) {
                cmp = diff;
                break;
            }
        }
        if (cmp === 0) {
            const offset32 = entry.view.getUint32(entry.offsetTableStart + mid * 4);
            if (offset32 & 0x80000000) {
                const largeIdx = offset32 & 0x7fffffff;
                const largePos = entry.largeOffsetTableStart + largeIdx * 8;
                const high = entry.view.getUint32(largePos);
                const low = entry.view.getUint32(largePos + 4);
                return high * 0x100000000 + low;
            }
            return offset32;
        }
        if (cmp < 0) lo = mid + 1;
        else hi = mid - 1;
    }
    return undefined;
}

/**
 * Load ALL pack index files (repos can have multiple packs) without decoding
 * every blob/tree SHA upfront: lookups binary-search the v2 fanout table directly.
 */
async function loadPackIndex(fs: MemoryFS): Promise<PackIndex | null> {
    try {
        const packDir = await fs.readdir('.git/objects/pack');
        const idxFiles = packDir.filter(f => f.endsWith('.idx'));
        const packFiles = new Set(packDir.filter(f => f.endsWith('.pack')));
        
        if (idxFiles.length === 0 || packFiles.size === 0) return null;

        const packs: PackIndexEntry[] = [];
        let totalObjects = 0;
        
        for (const idxFile of idxFiles) {
            const packName = idxFile.replace('.idx', '.pack');
            if (!packFiles.has(packName)) continue;
            
            const idxData = await fs.readFile(`.git/objects/pack/${idxFile}`);
            const entry = parsePackIndexMeta(idxData, `.git/objects/pack/${packName}`);
            if (entry) {
                packs.push(entry);
                totalObjects += entry.totalObjects;
            }
        }
        
        if (packs.length === 0) return null;
        debugLog('loadPackIndex', `Loaded ${packs.length} pack(s) with ${totalObjects} total objects`);
        
        return { packs, totalObjects };
    } catch (err) {
        // A repo with no packfiles (everything still loose) is normal, not an error.
        if ((err as { code?: string }).code !== 'ENOENT') debugError('loadPackIndex', 'Error:', err);
        return null;
    }
}

/**
 * Parse a v2 pack index header & section offsets without decoding all SHAs.
 */
function parsePackIndexMeta(data: Uint8Array, packPath: string): PackIndexEntry | null {
    if (data.byteLength < 8 + 256 * 4) return null;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    
    const magic = view.getUint32(0);
    if (magic !== 0xff744f63) {
        return null;
    }
    
    const version = view.getUint32(4);
    if (version !== 2) return null;

    const fanoutEnd = 8 + 256 * 4;
    const totalObjects = view.getUint32(fanoutEnd - 4);
    const shaTableStart = fanoutEnd;
    const shaTableEnd = shaTableStart + totalObjects * 20;
    const crcTableEnd = shaTableEnd + totalObjects * 4;
    const offsetTableStart = crcTableEnd;
    const largeOffsetTableStart = offsetTableStart + totalObjects * 4;

    return {
        packPath,
        idxData: data,
        view,
        totalObjects,
        shaTableStart,
        offsetTableStart,
        largeOffsetTableStart,
        objectCache: new Map(),
    };
}

async function readPackedObject(
    fs: MemoryFS,
    oid: string,
    packIndex: PackIndex
): Promise<{ type: string; data: Uint8Array } | null> {
    if (!hexToBytes20(oid, lookupShaScratch)) return null;
    for (const pack of packIndex.packs) {
        const offset = findOffsetInPackEntry(pack, lookupShaScratch);
        if (offset === undefined) continue;
        try {
            if (!pack.packData) {
                pack.packData = await fs.readFile(pack.packPath);
            }
            return readPackObject(pack.packData, offset, pack, packIndex, fs);
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Decompress data from a pack file.
 * Git pack files normally use raw DEFLATE, but some may have zlib-wrapped data.
 * We detect the zlib header (78 xx) and use the appropriate decompressor.
 */
function inflatePackData(data: Uint8Array): Uint8Array {
    // Check for zlib header: 78 01, 78 5e, 78 9c, or 78 da
    // These indicate zlib compression levels (no/low/default/best)
    if (data.length >= 2 && data[0] === 0x78 && 
        (data[1] === 0x01 || data[1] === 0x5e || data[1] === 0x9c || data[1] === 0xda)) {
        return unzlibSync(data);
    }
    
    // Otherwise use raw deflate (standard git pack format)
    return inflateSync(data);
}

function readPackObject(
    packData: Uint8Array,
    offset: number,
    packEntry: PackIndexEntry,
    packIndex: PackIndex,
    _fs: MemoryFS,
    depth: number = 0
): { type: string; data: Uint8Array } | null {
    const types = ['', 'commit', 'tree', 'blob', 'tag', '', 'ofs_delta', 'ref_delta'];
    
    // Prevent infinite recursion
    if (depth > 50) return null;
    
    if (offset < 0 || offset >= packData.length) return null;

    const cached = packEntry.objectCache.get(offset);
    if (cached) return cached;
    
    try {
        let pos = offset;
        let byte = packData[pos++];
        const type = (byte >> 4) & 0x7;
        let size = byte & 0x0f;
        let shift = 4;
        
        while (byte & 0x80) {
            if (pos >= packData.length) return null;
            byte = packData[pos++];
            size |= (byte & 0x7f) << shift;
            shift += 7;
        }

        let resolved: { type: string; data: Uint8Array } | null = null;

        if (type === 6) {
            // OFS_DELTA - offset delta
            byte = packData[pos++];
            let baseOffset = byte & 0x7f;
            while (byte & 0x80) {
                if (pos >= packData.length) return null;
                byte = packData[pos++];
                baseOffset = ((baseOffset + 1) << 7) | (byte & 0x7f);
            }
            // Pack files use raw DEFLATE (no zlib header)
            const deltaData = inflatePackData(packData.subarray(pos));
            const baseResult = readPackObject(packData, offset - baseOffset, packEntry, packIndex, _fs, depth + 1);
            if (!baseResult) return null;
            resolved = { type: baseResult.type, data: applyDelta(baseResult.data, deltaData) };
        } else if (type === 7) {
            // REF_DELTA - reference delta
            const baseShaBytes = packData.subarray(pos, pos + 20);
            pos += 20;
            const deltaData = inflatePackData(packData.subarray(pos));
            
            const baseOffset = findOffsetInPackEntry(packEntry, baseShaBytes);
            if (baseOffset === undefined) {
                return null;
            }
            const baseResult = readPackObject(packData, baseOffset, packEntry, packIndex, _fs, depth + 1);
            if (!baseResult) return null;
            resolved = { type: baseResult.type, data: applyDelta(baseResult.data, deltaData) };
        } else {
            // Non-delta object - decompress and return (raw DEFLATE)
            const objectData = inflatePackData(packData.subarray(pos));
            resolved = { type: types[type] || 'unknown', data: objectData.subarray(0, size) };
        }

        if (resolved && depth > 0) {
            if (packEntry.objectCache.size >= MAX_PACK_OBJECT_CACHE) packEntry.objectCache.clear();
            packEntry.objectCache.set(offset, resolved);
        }
        return resolved;
    } catch (err) {
        if (depth === 0) {
            debugError('readPackObject', 'Error at offset', offset, ':', err);
        }
        return null;
    }
}

function applyDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
    let pos = 0;
    
    // Read base size (variable length) - skip it, just need to advance pos
    let shift = 0;
    let byte: number;
    do {
        byte = delta[pos++];
        shift += 7;
    } while (byte & 0x80);
    
    let resultSize = 0;
    shift = 0;
    do {
        byte = delta[pos++];
        resultSize |= (byte & 0x7f) << shift;
        shift += 7;
    } while (byte & 0x80);
    
    const result = new Uint8Array(resultSize);
    let resultPos = 0;
    
    while (pos < delta.length) {
        const cmd = delta[pos++];
        if (cmd & 0x80) {
            let copyOffset = 0;
            let copySize = 0;
            if (cmd & 0x01) copyOffset |= delta[pos++];
            if (cmd & 0x02) copyOffset |= delta[pos++] << 8;
            if (cmd & 0x04) copyOffset |= delta[pos++] << 16;
            if (cmd & 0x08) copyOffset |= delta[pos++] << 24;
            if (cmd & 0x10) copySize |= delta[pos++];
            if (cmd & 0x20) copySize |= delta[pos++] << 8;
            if (cmd & 0x40) copySize |= delta[pos++] << 16;
            if (copySize === 0) copySize = 0x10000;
            result.set(base.subarray(copyOffset, copyOffset + copySize), resultPos);
            resultPos += copySize;
        } else if (cmd > 0) {
            result.set(delta.subarray(pos, pos + cmd), resultPos);
            pos += cmd;
            resultPos += cmd;
        }
    }
    
    return result;
}

function parseCommitObject(data: Uint8Array): {
    parents: string[];
    authorName: string;
    authoredAt: number;
    message: string;
} | null {
    const text = textDecoder.decode(data);
    const lines = text.split('\n');
    
    const parents: string[] = [];
    let authorName = 'Unknown';
    let authoredAt = Number.NaN;
    let messageStart = 0;
    
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line === '') {
            messageStart = i + 1;
            break;
        }
        if (line.startsWith('parent ')) {
            parents.push(line.slice(7));
        } else if (line.startsWith('author ')) {
            // Format: "author Name <email> timestamp timezone"
            const match = line.match(/^author (.+) <[^>]+> (\d+)/);
            if (match) {
                authorName = match[1];
                authoredAt = parseInt(match[2], 10) * 1000;
            }
        }
    }
    
    const message = lines.slice(messageStart).join('\n');
    
    return { parents, authorName, authoredAt, message };
}

async function readTextFile(fs: MemoryFS, path: string): Promise<string | null> {
    try {
        const data = await fs.readFile(path);
        return textDecoder.decode(data);
    } catch {
        return null;
    }
}

function parsePackedRefs(text: string): Map<string, string> {
    const refs = new Map<string, string>();
    for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
        const [sha, ref] = trimmed.split(' ');
        if (sha && ref) {
            refs.set(ref, sha);
        }
    }
    return refs;
}

async function readHeadInfo(fs: MemoryFS): Promise<{ ref?: string; sha?: string | null } | null> {
    const headText = await readTextFile(fs, '.git/HEAD');
    if (!headText) return null;
    const trimmed = headText.trim();
    if (trimmed.startsWith('ref:')) {
        return { ref: trimmed.replace(/^ref:\s*/, ''), sha: null };
    }
    if (/^[0-9a-f]{40}$/i.test(trimmed)) {
        return { sha: trimmed };
    }
    return null;
}

/**
 * Simple in-memory filesystem for isomorphic-git.
 * isomorphic-git expects methods under fs.promises.*
 */
interface MemoryFSPromises {
    readFile(path: string): Promise<Uint8Array>;
    writeFile(path: string, data: Uint8Array): Promise<void>;
    readdir(path: string): Promise<string[]>;
    stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; size: number }>;
    mkdir(path: string): Promise<void>;
    lstat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; size: number }>;
    readlink(path: string): Promise<string>;
    symlink(target: string, path: string): Promise<void>;
    unlink(path: string): Promise<void>;
    rmdir(path: string): Promise<void>;
}

interface MemoryFS {
    promises: MemoryFSPromises;
    readFile(path: string): Promise<Uint8Array>;
    writeFile(path: string, data: Uint8Array): Promise<void>;
    readdir(path: string): Promise<string[]>;
}

function createMemoryFS(): MemoryFS {
    const files = new Map<string, Uint8Array>();
    const dirs = new Set<string>(['.', '.git']);

    const normalizePath = (p: string): string => {
        return p.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '').replace(/\/+/g, '/');
    };

    const createFsError = (code: string, path: string): Error => {
        const err = new Error(`${code}: ${path}`) as Error & { code?: string };
        err.code = code;
        return err;
    };

    const ensureParentDirs = (path: string): void => {
        const parts = path.split('/');
        let current = '';
        for (let i = 0; i < parts.length - 1; i++) {
            current = current ? current + '/' + parts[i] : parts[i];
            dirs.add(current);
        }
    };

    const readFile = async (path: string): Promise<Uint8Array> => {
        const normalized = normalizePath(path);
        const data = files.get(normalized);
        if (!data) {
            throw createFsError('ENOENT', path);
        }
        return data;
    };

    const writeFile = async (path: string, data: Uint8Array): Promise<void> => {
        const normalized = normalizePath(path);
        ensureParentDirs(normalized);
        files.set(normalized, data);
    };

    const readdir = async (path: string): Promise<string[]> => {
        const normalized = normalizePath(path);
        const hasDir = dirs.has(normalized) ||
            Array.from(files.keys()).some(f => f.startsWith(normalized + '/'));
        if (!hasDir && normalized !== '') {
            throw createFsError('ENOENT', path);
        }
        const prefix = normalized ? normalized + '/' : '';
        const entries = new Set<string>();

        for (const filePath of files.keys()) {
            if (filePath.startsWith(prefix)) {
                const remainder = filePath.slice(prefix.length);
                const firstPart = remainder.split('/')[0];
                if (firstPart) entries.add(firstPart);
            }
        }

        for (const dirPath of dirs) {
            if (dirPath.startsWith(prefix) && dirPath !== normalized) {
                const remainder = dirPath.slice(prefix.length);
                const firstPart = remainder.split('/')[0];
                if (firstPart) entries.add(firstPart);
            }
        }

        return Array.from(entries);
    };

    const stat = async (path: string) => {
        const normalized = normalizePath(path);
        const isFile = files.has(normalized);
        const isDir = dirs.has(normalized) ||
            Array.from(files.keys()).some(f => f.startsWith(normalized + '/'));

        if (!isFile && !isDir) {
            throw createFsError('ENOENT', path);
        }

        return {
            isFile: () => isFile,
            isDirectory: () => isDir && !isFile,
            size: isFile ? files.get(normalized)!.length : 0,
        };
    };

    const mkdir = async (path: string): Promise<void> => {
        const normalized = normalizePath(path);
        dirs.add(normalized);
    };

    const lstat = async (path: string) => {
        const s = await stat(path);
        return {
            ...s,
            isSymbolicLink: () => false,
        };
    };

    const readlink = async (path: string): Promise<string> => {
        throw createFsError('ENOSYS', path);
    };

    const symlink = async (_target: string, path: string): Promise<void> => {
        throw createFsError('ENOSYS', path);
    };

    const unlink = async (path: string): Promise<void> => {
        const normalized = normalizePath(path);
        files.delete(normalized);
    };

    const rmdir = async (path: string): Promise<void> => {
        const normalized = normalizePath(path);
        dirs.delete(normalized);
    };

    const promisesApi: MemoryFSPromises = {
        readFile,
        writeFile,
        readdir,
        stat,
        mkdir,
        lstat,
        readlink,
        symlink,
        unlink,
        rmdir,
    };

    return {
        promises: promisesApi,
        readFile,
        writeFile,
        readdir,
    };
}
