import type {
    CommitNode,
    RepoGraph,
    RepoMetrics,
    PositionedNode,
    CommitEdge,
} from './types';

/**
 * Build topological order of commits (parents before children).
 * Uses Kahn's algorithm for stable ordering.
 */
export function buildTopoOrder(commits: Map<string, CommitNode>): string[] {
    const inDegree = new Map<string, number>();
    const children = new Map<string, string[]>();

    for (const [id, commit] of commits) {
        if (!inDegree.has(id)) {
            inDegree.set(id, 0);
        }
        if (!children.has(id)) {
            children.set(id, []);
        }

        for (const parentId of commit.parents) {
            if (commits.has(parentId)) {
                const parentChildren = children.get(parentId) ?? [];
                parentChildren.push(id);
                children.set(parentId, parentChildren);
                inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
            }
        }
    }

    // Ready set as a binary min-heap keyed by (authoredAt, id) so we always emit
    // the oldest ready commit next — deterministically and in O(n log n), instead
    // of re-sorting the whole queue on every insert (the old O(n² log n) hot path
    // that stalled large repos at import time).
    const ready = new MinHeap((a, b) => {
        const ta = commits.get(a)?.authoredAt ?? 0;
        const tb = commits.get(b)?.authoredAt ?? 0;
        if (ta !== tb) return ta - tb;
        return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const [id, degree] of inDegree) {
        if (degree === 0) ready.push(id);
    }

    const result: string[] = [];
    while (ready.size > 0) {
        const id = ready.pop()!;
        result.push(id);
        const commitChildren = children.get(id) ?? [];
        for (const childId of commitChildren) {
            const newDegree = (inDegree.get(childId) ?? 1) - 1;
            inDegree.set(childId, newDegree);
            if (newDegree === 0) ready.push(childId);
        }
    }

    return result;
}

class MinHeap {
    private readonly data: string[] = [];
    constructor(private readonly cmp: (a: string, b: string) => number) {}
    get size(): number {
        return this.data.length;
    }
    push(v: string): void {
        const d = this.data;
        d.push(v);
        let i = d.length - 1;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (this.cmp(d[i], d[p]) >= 0) break;
            [d[i], d[p]] = [d[p], d[i]];
            i = p;
        }
    }
    pop(): string | undefined {
        const d = this.data;
        if (d.length === 0) return undefined;
        const top = d[0];
        const last = d.pop()!;
        if (d.length > 0) {
            d[0] = last;
            let i = 0;
            const n = d.length;
            for (;;) {
                const l = 2 * i + 1;
                const r = l + 1;
                let m = i;
                if (l < n && this.cmp(d[l], d[m]) < 0) m = l;
                if (r < n && this.cmp(d[r], d[m]) < 0) m = r;
                if (m === i) break;
                [d[i], d[m]] = [d[m], d[i]];
                i = m;
            }
        }
        return top;
    }
}

/**
 * Assign lanes to commits for visualization.
 * Main branch stays in lane 0, feature branches get higher lanes.
 * Same-branch commits stay in the same lane.
 */
export function assignLanes(
    commits: Map<string, CommitNode>,
    topoOrder: string[]
): Map<string, number> {
    const lanes = new Map<string, number>();

    const childrenOf = new Map<string, string[]>();
    for (const [id, commit] of commits) {
        for (const parentId of commit.parents) {
            if (commits.has(parentId)) {
                const children = childrenOf.get(parentId) ?? [];
                children.push(id);
                childrenOf.set(parentId, children);
            }
        }
    }

    // Track which lanes are in use at each "row" (we'll track globally for simplicity)
    const laneInUse = new Map<number, string>(); // lane -> current commit id using it
    let nextFreeLane = 0;

    // Process in TOPO order (oldest first), assigning lanes
    // This way parents get lanes first, children can inherit
    for (const id of topoOrder) {
        const commit = commits.get(id);
        if (!commit) continue;

        let assignedLane = -1;

        if (commit.branchHints && commit.branchHints.length > 0) {
            const hint = commit.branchHints[0].toLowerCase();
            if (hint === 'main' || hint === 'master') {
                assignedLane = 0;
            }
        }

        if (assignedLane === -1 && commit.parents.length > 0) {
            const firstParent = commit.parents[0];
            if (lanes.has(firstParent)) {
                const parentLane = lanes.get(firstParent)!;
                // Check if this is a merge - if so and we're the "main" child, use parent's lane
                const parentChildren = childrenOf.get(firstParent) ?? [];
                if (parentChildren.length === 1 || parentChildren[0] === id) {
                    assignedLane = parentLane;
                }
            }
        }

        if (assignedLane === -1) {
            while (laneInUse.has(nextFreeLane)) {
                nextFreeLane++;
            }
            assignedLane = nextFreeLane;
        }

        lanes.set(id, assignedLane);
        laneInUse.set(assignedLane, id);
    }

    return lanes;
}

export function computeMetrics(commits: Map<string, CommitNode>): RepoMetrics {
    const authorCommits = new Map<string, number>();
    let mergeCount = 0;
    let totalAdditions = 0;
    let totalDeletions = 0;
    let minTime = Infinity;
    let maxTime = -Infinity;

    for (const commit of commits.values()) {
        const count = authorCommits.get(commit.authorName) ?? 0;
        authorCommits.set(commit.authorName, count + 1);

        if (commit.parents.length > 1) {
            mergeCount++;
        }

        if (commit.stats) {
            totalAdditions += commit.stats.additions ?? 0;
            totalDeletions += commit.stats.deletions ?? 0;
        }

        if (commit.authoredAt < minTime) minTime = commit.authoredAt;
        if (commit.authoredAt > maxTime) maxTime = commit.authoredAt;
    }

    return {
        commitCount: commits.size,
        mergeCount,
        authorCount: authorCommits.size,
        authorCommits,
        totalAdditions,
        totalDeletions,
        timeSpan: maxTime > minTime ? maxTime - minTime : 0,
    };
}

export function generatePositionedNodes(
    graph: RepoGraph
): PositionedNode[] {
    const nodes: PositionedNode[] = [];
    const depthMap = new Map<string, number>();

    for (const id of graph.topoOrder) {
        const commit = graph.commits.get(id);
        if (!commit) continue;

        let depth = 0;
        for (const parentId of commit.parents) {
            const parentDepth = depthMap.get(parentId);
            if (parentDepth !== undefined) {
                depth = Math.max(depth, parentDepth + 1);
            }
        }
        depthMap.set(id, depth);
    }

    let minTime = Infinity;
    let maxTime = -Infinity;
    for (const commit of graph.commits.values()) {
        if (commit.authoredAt < minTime) minTime = commit.authoredAt;
        if (commit.authoredAt > maxTime) maxTime = commit.authoredAt;
    }
    const timeRange = maxTime - minTime || 1;

    for (const id of graph.topoOrder) {
        const commit = graph.commits.get(id);
        if (!commit) continue;

        nodes.push({
            id,
            t: (commit.authoredAt - minTime) / timeRange,
            lane: graph.lanes.get(id) ?? 0,
            depth: depthMap.get(id) ?? 0,
            commit,
        });
    }

    return nodes;
}

export function generateEdges(graph: RepoGraph): CommitEdge[] {
    const edges: CommitEdge[] = [];

    for (const [id, commit] of graph.commits) {
        const isMerge = commit.parents.length > 1;
        for (const parentId of commit.parents) {
            if (graph.commits.has(parentId)) {
                edges.push({
                    from: parentId,
                    to: id,
                    isMerge,
                });
            }
        }
    }

    return edges;
}

const geometryCache = new WeakMap<RepoGraph, { nodes: PositionedNode[]; edges: CommitEdge[] }>();

/** Cached positioned nodes and edges shared across the store and poster pipeline. */
export function getGraphGeometry(graph: RepoGraph): { nodes: PositionedNode[]; edges: CommitEdge[] } {
    let cached = geometryCache.get(graph);
    if (!cached) {
        cached = {
            nodes: generatePositionedNodes(graph),
            edges: generateEdges(graph),
        };
        geometryCache.set(graph, cached);
    }
    return cached;
}

export function buildRepoGraph(
    commits: Map<string, CommitNode>,
    refs: Map<string, string> = new Map(),
    defaultBranch?: string
): RepoGraph {
    // Clamp commit timestamps to a sane window at the single import funnel, so a
    // forged/garbage committer date (year 9999, NaN, negative) can't blow up the
    // downstream art pipeline (giant bucket arrays, thousands of year-rings).
    const maxTs = Date.now() + 24 * 60 * 60 * 1000; // now + 1 day (clock-skew slack)
    for (const c of commits.values()) {
        if (!Number.isFinite(c.authoredAt) || c.authoredAt < 0 || c.authoredAt > maxTs) {
            c.dateClamped = true;
            c.authoredAt = Number.isFinite(c.authoredAt) ? Math.max(0, Math.min(maxTs, c.authoredAt)) : maxTs;
        }
    }

    const topoOrder = buildTopoOrder(commits);
    const lanes = assignLanes(commits, topoOrder);
    const metrics = computeMetrics(commits);

    let defaultHead = '';
    if (defaultBranch && refs.has(defaultBranch)) {
        defaultHead = refs.get(defaultBranch)!;
    } else if (refs.has('main')) {
        defaultHead = refs.get('main')!;
    } else if (refs.has('master')) {
        defaultHead = refs.get('master')!;
    } else if (refs.size > 0) {
        defaultHead = Array.from(refs.values())[0];
    }
    // The remote branch may have advanced while we were loading its history.
    if (!commits.has(defaultHead)) defaultHead = topoOrder.at(-1) ?? '';

    return {
        commits,
        heads: refs,
        defaultBranch,
        defaultHead,
        topoOrder,
        lanes,
        metrics,
    };
}

/**
 * The repo as it stood at an earlier moment: every commit authored on or
 * before `untilMs`, with the default branch pointing at the newest of them on
 * the main line. Used for sources that cannot be asked for a dated history
 * (folders, zips, Bitbucket).
 */
export function snapshotGraphAt(graph: RepoGraph, untilMs: number): RepoGraph {
    const commits = new Map<string, CommitNode>();
    for (const [id, commit] of graph.commits) {
        if (commit.authoredAt <= untilMs) commits.set(id, commit);
    }
    if (commits.size === 0) {
        throw new Error('No commits on or before that date. Pick a later day.');
    }
    // A parent can carry a later author date than its child (rebases, clock
    // skew); cut those links so nothing points outside the snapshot.
    for (const [id, commit] of commits) {
        if (commit.parents.some((p) => !commits.has(p))) {
            commits.set(id, { ...commit, parents: commit.parents.filter((p) => commits.has(p)) });
        }
    }

    // Walk back from today's head along first parents to the snapshot's head.
    let head: string | undefined = graph.defaultHead;
    const seen = new Set<string>();
    while (head && !commits.has(head) && !seen.has(head)) {
        seen.add(head);
        head = graph.commits.get(head)?.parents[0];
    }
    if (!head || !commits.has(head)) {
        head = [...commits.values()].reduce((a, b) => (b.authoredAt > a.authoredAt ? b : a)).id;
    }

    let defaultBranch = 'main';
    const refs = new Map<string, string>();
    for (const [name, sha] of graph.heads) {
        if (sha === graph.defaultHead) defaultBranch = name;
        else if (commits.has(sha)) refs.set(name, sha);
    }
    refs.set(defaultBranch, head);
    const snapshot = buildRepoGraph(commits, refs, defaultBranch);
    if (graph.coverageWarning) snapshot.coverageWarning = graph.coverageWarning;
    return snapshot;
}
