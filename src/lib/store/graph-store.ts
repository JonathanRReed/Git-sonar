import { create } from 'zustand';
import type { RepoGraph, PositionedNode, CommitEdge, BackgroundStyle } from '@lib/git/types';
import type { Theme, ThemeId } from '@lib/themes';
import { getGraphGeometry } from '@lib/git/graph';
import { getTheme, applyThemeToCSS, getSavedTheme, saveTheme } from '@lib/themes';
import {
    type PosterConfig,
    makePosterConfig,
} from '@lib/art/poster-config';

const AUTH_TOKEN_STORAGE_KEY = 'git-sonar-auth-token';

function getSavedAuthToken(): string | null {
    if (typeof window === 'undefined') return null;
    try {
        return sessionStorage.getItem(AUTH_TOKEN_STORAGE_KEY) ?? localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
    } catch {
        return null;
    }
}

function saveAuthToken(token: string | null, remember: boolean): void {
    if (typeof window === 'undefined') return;
    try {
        if (token) {
            sessionStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
            if (remember) {
                localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
            } else {
                localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
            }
        } else {
            sessionStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
            localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
        }
    } catch {
        // ignore storage errors
    }
}

/** What the import in flight is doing, shown in the empty frame while it loads. */
export interface ImportStatus {
    name: string;
    /** Commits found so far (0 while the count is unknown). */
    found: number;
}

/** An earlier moment to capture: the repo as it stood at the end of that day. */
export interface Moment {
    /** End of the chosen day, Unix ms (UTC). */
    untilMs: number;
    /** The day as typed, YYYY-MM-DD. */
    date: string;
    /** What happened that day, e.g. "Reached 1,000 stars". May be empty. */
    label: string;
}

/** Build a Moment from a YYYY-MM-DD date and an optional label; null if the date is not valid. */
export function makeMoment(date: string | null | undefined, label: string | null | undefined = ''): Moment | null {
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const untilMs = Date.parse(`${date}T23:59:59.999Z`);
    if (!Number.isFinite(untilMs)) return null;
    return { untilMs, date, label: (label ?? '').trim().slice(0, 80) };
}

/** "Mar 3, 2024" for a Moment's day. */
export function formatMomentDate(moment: Moment): string {
    return new Date(moment.untilMs).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

export type ViewMode = 'inspect' | 'poster' | 'calendar' | 'wrapped';

export type LayoutMode = 'vertical' | 'horizontal' | 'radial';

export interface Profile {
    login: string;
    year: number;
}

interface GraphState {
    profile: Profile | null;
    graph: RepoGraph | null;
    nodes: PositionedNode[];
    edges: CommitEdge[];
    selectedId: string | null;
    viewMode: ViewMode;
    layoutMode: LayoutMode;
    themeId: ThemeId;
    theme: Theme;
    backgroundStyle: BackgroundStyle;
    reducedMotion: boolean;
    showHelp: boolean;
    showDetails: boolean;
    showTeaching: boolean;
    isLoading: boolean;
    error: string | null;
    hasMoreCommits: boolean;
    /** Current repo path for reloading (e.g., "owner/repo") */
    currentRepoPath: string | null;
    /** Active demo dataset id (e.g. "showcase"), so share links can reload it. */
    currentDemo: string | null;
    /** Name of a locally opened folder or archive, for display and filenames. */
    currentSourceName: string | null;
    /** Live progress of the import in flight (null when idle). */
    importStatus: ImportStatus | null;
    /** The earlier moment being captured, or null for the repo as it is now. */
    moment: Moment | null;
    currentRepoProvider: 'github' | 'gitlab' | 'bitbucket' | null;
    authToken: string | null;
    loadedCommitCount: number;
    posterTitle: string;
    showTimeline: boolean;
    showDatelines: boolean;
    posterSubtitle: string;
    showWatermark: boolean;
    showSignature: boolean;
    showHeatmap: boolean;
    /** Structured poster/art studio configuration (template, palette, encoding, size, seed…) */
    posterConfig: PosterConfig;
}

interface GraphActions {
    openProfile: (profile: Profile) => void;
    setGraph: (graph: RepoGraph) => void;
    clearGraph: () => void;
    selectCommit: (id: string | null) => void;
    navigateNext: () => void;
    navigatePrev: () => void;
    navigateLane: (direction: 'up' | 'down') => void;
    setViewMode: (mode: ViewMode) => void;
    setLayoutMode: (mode: LayoutMode) => void;
    setBackgroundStyle: (style: BackgroundStyle) => void;
    setTheme: (themeId: ThemeId) => void;
    setReducedMotion: (enabled: boolean) => void;
    toggleHelp: () => void;
    toggleDetails: () => void;
    toggleTeaching: () => void;
    setLoading: (loading: boolean) => void;
    setError: (error: string | null) => void;
    setRepoPath: (path: string | null, provider: 'github' | 'gitlab' | 'bitbucket' | null, hasMore: boolean) => void;
    /** Record which demo dataset is active (for shareable demo permalinks). */
    setCurrentDemo: (demo: string | null) => void;
    setSourceName: (name: string | null) => void;
    /** Report import progress (null clears it). */
    setImportStatus: (status: ImportStatus | null) => void;
    /** Choose an earlier moment to capture (null for now). */
    setMoment: (moment: Moment | null) => void;
    setAuthToken: (token: string | null, remember?: boolean) => void;
    setPosterTitle: (title: string) => void;
    setPosterSubtitle: (subtitle: string) => void;
    toggleWatermark: () => void;
    toggleSignature: () => void;
    toggleHeatmap: () => void;
    toggleTimeline: () => void;
    toggleDatelines: () => void;
    /** Replace the entire poster config (e.g. from a permalink). */
    setPosterConfig: (config: PosterConfig) => void;
    /** Merge a partial update into the poster config. */
    updatePosterConfig: (patch: Partial<PosterConfig>) => void;
    /** Reset poster config to defaults (keeps any title already typed). */
    resetPosterConfig: () => void;
    /** Zoom control callbacks - set by GraphCanvas */
    zoomIn: () => void;
    zoomOut: () => void;
    resetView: () => void;
    registerZoomCallbacks: (callbacks: { zoomIn: () => void; zoomOut: () => void; resetView: () => void }) => void;
}

export type GraphStore = GraphState & GraphActions;

/**
 * The poster a new session opens on: Pulsar, the style that holds up for any
 * repo size. Values mirror its preset in art/templates (kept literal here so
 * the store does not pull the template code into every island).
 */
function freshPosterConfig(themeId: ThemeId, title = ''): PosterConfig {
    return makePosterConfig({ themeId, title, template: 'pulsar', paletteMood: 'mono', seed: 'pulse' });
}

export const useGraphStore = create<GraphStore>((set, get) => {
    const savedThemeId = getSavedTheme();
    const initialTheme = getTheme(savedThemeId);
    const savedAuthToken = getSavedAuthToken();
    applyThemeToCSS(initialTheme);

    return {
        profile: null,
        graph: null,
        nodes: [],
        edges: [],
        selectedId: null,
        viewMode: 'poster',
        layoutMode: 'vertical',
        themeId: savedThemeId,
        theme: initialTheme,
        backgroundStyle: { type: 'solid' },
        reducedMotion: false,
        showHelp: false,
        showDetails: false,
        showTeaching: false,
        isLoading: false,
        error: null,
        hasMoreCommits: false,
        currentRepoPath: null,
        currentRepoProvider: null,
        currentDemo: null,
        currentSourceName: null,
        importStatus: null,
        moment: null,
        authToken: savedAuthToken,
        loadedCommitCount: 0,
        posterTitle: '',
        posterSubtitle: '',
        showTimeline: false,
        showDatelines: true,
        showWatermark: true,
        showSignature: true,
        showHeatmap: false,
        posterConfig: freshPosterConfig(savedThemeId),
        openProfile: (profile) => set({ profile, viewMode: 'wrapped', error: null, moment: null }),
        setGraph: (graph) => {
            const { nodes, edges } = getGraphGeometry(graph);
            set({
                graph,
                nodes,
                edges,
                selectedId: graph.defaultHead,
                error: null,
                isLoading: false,
                loadedCommitCount: graph.commits.size,
                currentDemo: null,
                currentSourceName: null,
                importStatus: null,
            });
        },
        clearGraph: () => {
            set({
                graph: null,
                profile: null,
                viewMode: 'poster',
                nodes: [],
                edges: [],
                selectedId: null,
                showDetails: false,
                showTeaching: false,
                error: null,
                isLoading: false,
                hasMoreCommits: false,
                currentRepoPath: null,
                currentRepoProvider: null,
                currentDemo: null,
                currentSourceName: null,
                importStatus: null,
                moment: null,
                loadedCommitCount: 0,
                posterTitle: '',
                posterSubtitle: '',
                showTimeline: false,
                showDatelines: true,
                showWatermark: true,
                showSignature: true,
                showHeatmap: false,
                posterConfig: freshPosterConfig(get().themeId),
            });
        },
        selectCommit: (id) => {
            set({ selectedId: id });
        },
        navigateNext: () => {
            const { nodes, selectedId } = get();
            if (!selectedId || nodes.length === 0) return;

            const currentIdx = nodes.findIndex((n) => n.id === selectedId);
            if (currentIdx === -1) return;

            const currentLane = nodes[currentIdx].lane;

            for (let i = currentIdx + 1; i < nodes.length; i++) {
                if (nodes[i].lane === currentLane) {
                    set({ selectedId: nodes[i].id });
                    return;
                }
            }

            if (currentIdx < nodes.length - 1) {
                set({ selectedId: nodes[currentIdx + 1].id });
            }
        },
        navigatePrev: () => {
            const { nodes, selectedId } = get();
            if (!selectedId || nodes.length === 0) return;

            const currentIdx = nodes.findIndex((n) => n.id === selectedId);
            if (currentIdx === -1) return;

            const currentLane = nodes[currentIdx].lane;

            for (let i = currentIdx - 1; i >= 0; i--) {
                if (nodes[i].lane === currentLane) {
                    set({ selectedId: nodes[i].id });
                    return;
                }
            }

            if (currentIdx > 0) {
                set({ selectedId: nodes[currentIdx - 1].id });
            }
        },
        navigateLane: (direction) => {
            const { nodes, selectedId } = get();
            if (!selectedId || nodes.length === 0) return;

            const currentIdx = nodes.findIndex((n) => n.id === selectedId);
            if (currentIdx === -1) return;

            const currentNode = nodes[currentIdx];
            const targetLane =
                direction === 'up' ? currentNode.lane - 1 : currentNode.lane + 1;

            const candidates = nodes.filter((n) => n.lane === targetLane);
            if (candidates.length === 0) return;

            let closest = candidates[0];
            let closestDist = Math.abs(closest.t - currentNode.t);

            for (const n of candidates) {
                const dist = Math.abs(n.t - currentNode.t);
                if (dist < closestDist) {
                    closest = n;
                    closestDist = dist;
                }
            }

            set({ selectedId: closest.id });
        },
        setViewMode: (mode) => {
            set({ viewMode: mode });
        },
        setLayoutMode: (mode) => {
            set({ layoutMode: mode });
        },
        setBackgroundStyle: (style) => {
            set({ backgroundStyle: style });
        },
        setTheme: (newThemeId) => {
            const newTheme = getTheme(newThemeId);
            applyThemeToCSS(newTheme);
            saveTheme(newThemeId);
            set((state) => ({
                themeId: newThemeId,
                theme: newTheme,
                posterConfig: makePosterConfig({ ...state.posterConfig, themeId: newThemeId }),
            }));
        },
        setReducedMotion: (enabled) => {
            set({ reducedMotion: enabled });
        },
        toggleHelp: () => {
            set((state) => ({ showHelp: !state.showHelp }));
        },
        toggleDetails: () => {
            set((state) => ({ showDetails: !state.showDetails }));
        },
        toggleTeaching: () => {
            set((state) => ({ showTeaching: !state.showTeaching }));
        },
        setLoading: (loading) => {
            set({ isLoading: loading });
        },
        setError: (error) => {
            // Only a real error ends the import in flight; clearing the last
            // error (done at the start of every import) must not.
            set(error ? { error, isLoading: false, importStatus: null } : { error: null });
        },
        setRepoPath: (path, provider, hasMore) => {
            set({ currentRepoPath: path, currentRepoProvider: provider, hasMoreCommits: hasMore, currentDemo: null });
        },
        setCurrentDemo: (demo) => {
            set({ currentDemo: demo });
        },
        setSourceName: (name) => {
            set({ currentSourceName: name });
        },
        setImportStatus: (status) => {
            set({ importStatus: status });
        },
        setMoment: (moment) => {
            set({ moment });
        },
        setAuthToken: (token, remember = false) => {
            saveAuthToken(token, remember);
            set({ authToken: token });
        },
        setPosterTitle: (title) => {
            set({ posterTitle: title });
        },
        setPosterSubtitle: (subtitle) => {
            set({ posterSubtitle: subtitle });
        },
        toggleWatermark: () => {
            set((state) => ({ showWatermark: !state.showWatermark }));
        },
        toggleSignature: () => {
            set((state) => ({ showSignature: !state.showSignature }));
        },
        toggleHeatmap: () => {
            set((state) => ({ showHeatmap: !state.showHeatmap }));
        },
        toggleTimeline: () => {
            set((state) => ({ showTimeline: !state.showTimeline }));
        },
        toggleDatelines: () => {
            set((state) => ({ showDatelines: !state.showDatelines }));
        },
        setPosterConfig: (config) => {
            set({ posterConfig: config });
        },
        updatePosterConfig: (patch) => {
            set((state) => ({ posterConfig: makePosterConfig({ ...state.posterConfig, ...patch }) }));
        },
        resetPosterConfig: () => {
            set((state) => ({
                posterConfig: freshPosterConfig(state.themeId, state.posterConfig.title),
            }));
        },
        // Zoom control callbacks - initialized as no-ops, registered by GraphCanvas
        zoomIn: () => {},
        zoomOut: () => {},
        resetView: () => {},
        registerZoomCallbacks: (callbacks) => {
            set({
                zoomIn: callbacks.zoomIn,
                zoomOut: callbacks.zoomOut,
                resetView: callbacks.resetView,
            });
        },
    };
});
