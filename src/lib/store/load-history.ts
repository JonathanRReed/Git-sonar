import type { RepoGraph } from '@lib/git/types';
import { useGraphStore } from './graph-store';

export const MAX_HISTORY_COMMITS = 5000;

/** Only offer another request if a loaded commit points to history we can fetch. */
export function canLoadMore(graph: RepoGraph): boolean {
    if (!graph.coverageWarning || graph.commits.size >= MAX_HISTORY_COMMITS) return false;
    for (const node of graph.commits.values()) {
        if (node.parents.some(id => !graph.commits.has(id))) return true;
    }
    return false;
}

export async function loadMoreHistory(): Promise<void> {
    const state = useGraphStore.getState();
    const { graph, currentRepoPath: path, currentRepoProvider: provider } = state;
    if (!path || !provider || !graph || state.isLoading || !state.hasMoreCommits) return;
    if (!window.confirm(`Load up to ${MAX_HISTORY_COMMITS.toLocaleString()} commits? Large repositories may slow down your browser.`)) return;

    state.setLoading(true);
    state.setError(null);
    try {
        const imports = await import('@lib/git/import-git');
        const read = { github: imports.parseGitHubRepo, gitlab: imports.parseGitLabRepo, bitbucket: imports.parseBitbucketRepo };
        const next = await read[provider](path, {
            maxCommits: MAX_HISTORY_COMMITS,
            authToken: state.authToken ?? undefined,
            until: state.moment?.untilMs,
            existingGraph: graph,
        });
        if (useGraphStore.getState().graph !== graph) return;
        state.setGraph(next);
        state.setRepoPath(path, provider, canLoadMore(next));
    } catch (error) {
        if (useGraphStore.getState().graph === graph) {
            state.setError(error instanceof Error ? error.message : 'Failed to load commits');
        }
    }
}
