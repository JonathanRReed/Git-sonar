export interface CommitStats {
    additions?: number;
    deletions?: number;
}

export interface CommitNode {
    /** Full SHA hash of the commit */
    id: string;
    /** Parent commit SHAs (empty for root commits, multiple for merges) */
    parents: string[];
    authorName: string;
    /** MD5 hash of author's email (for Gravatar) */
    authorEmailHash?: string;
    /** Commit timestamp in Unix milliseconds */
    authoredAt: number;
    /** The graph has a fallback position, but the commit has no usable calendar date. */
    dateClamped?: boolean;
    /** First line of commit message */
    messageSubject: string;
    /** Branch names that point to or contain this commit */
    branchHints?: string[];
    stats?: CommitStats;
}

export interface RepoMetrics {
    commitCount: number;
    /** Number of merge commits (commits with 2+ parents) */
    mergeCount: number;
    authorCount: number;
    authorCommits: Map<string, number>;
    totalAdditions: number;
    totalDeletions: number;
    /** Time span from oldest to newest commit in ms */
    timeSpan: number;
}

export interface RepoGraph {
    /** Known gap in the imported history, also marked on annual exports. */
    coverageWarning?: string;
    commits: Map<string, CommitNode>;
    heads: Map<string, string>;
    /** The provider can tell us this name before the branch list arrives. */
    defaultBranch?: string;
    defaultHead: string;
    /** Commits in topological order (parents before children) */
    topoOrder: string[];
    lanes: Map<string, number>;
    metrics: RepoMetrics;
}

export interface PositionedNode {
    id: string;
    /** Normalized time position (0 = oldest, 1 = newest) */
    t: number;
    /** Lane index for horizontal positioning */
    lane: number;
    /** Depth from root commits */
    depth: number;
    commit: CommitNode;
}

export interface CommitEdge {
    from: string;
    to: string;
    isMerge: boolean;
}

export interface RawCommit {
    /** Full SHA hash */
    sha: string;
    parents: string[];
    author: string;
    email?: string;
    /** ISO 8601 date string */
    date: string;
    subject: string;
    additions?: number;
    deletions?: number;
    branchHints?: string[];
}

export interface GitSonarExport {
    name: string;
    /** Export timestamp (ISO 8601) */
    exportedAt: string;
    version: string;
    defaultBranch?: string;
    refs?: Record<string, string>;
    commits: RawCommit[];
}

export interface ThemeColors {
    base: string;
    surface: string;
    overlay: string;
    muted: string;
    subtle: string;
    text: string;
    love: string;
    gold: string;
    rose: string;
    pine: string;
    foam: string;
    iris: string;
    highlightLow: string;
    highlightMed: string;
    highlightHigh: string;
}

export type ThemeVariant = 'dark' | 'light';

export interface Theme {
    id: string;
    name: string;
    variant: ThemeVariant;
    colors: ThemeColors;
    /** A second paper colour the sheet fades into, with the fade's angle in degrees. */
    wash?: { color: string; angle: number };
    /** Hand-picked colours for authors and branches, used in order instead of generated hues. */
    inks?: string[];
}

export type LayoutMode = 'vertical' | 'horizontal' | 'radial' | 'compact';

export interface BackgroundStyle {
    type: 'solid' | 'transparent' | 'gradient' | 'grid';
    color?: string;
    gradientStart?: string;
    gradientEnd?: string;
    gradientAngle?: number;
}

export interface ExportOptions {
    format: 'png' | 'svg' | 'jpeg';
    scale: 1 | 2 | 4;
    width?: number;
    height?: number;
    background: BackgroundStyle;
    includeLabels: boolean;
    includeTooltips: boolean;
}
