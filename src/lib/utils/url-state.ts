import type { ViewMode, LayoutMode } from '@lib/store/graph-store';
import { THEME_IDS, type ThemeId } from '@lib/themes';

export interface ShareableState {
    /** Repository provider and path */
    github?: string;
    gitlab?: string;
    bitbucket?: string;
    theme?: ThemeId;
    layout?: LayoutMode;
    view?: ViewMode;
    /** Selected commit SHA (short) */
    commit?: string;
}

const VALID_THEMES: ThemeId[] = THEME_IDS;
const VALID_LAYOUTS: LayoutMode[] = ['vertical', 'horizontal', 'radial'];
const VALID_VIEWS: ViewMode[] = ['inspect', 'poster', 'calendar', 'wrapped'];

export function parseUrlState(search: string): ShareableState {
    const params = new URLSearchParams(search);
    const state: ShareableState = {};

    const github = params.get('github');
    const gitlab = params.get('gitlab');
    const bitbucket = params.get('bitbucket');

    if (github) state.github = github;
    if (gitlab) state.gitlab = gitlab;
    if (bitbucket) state.bitbucket = bitbucket;

    const theme = params.get('theme');
    if (theme && VALID_THEMES.includes(theme as ThemeId)) {
        state.theme = theme as ThemeId;
    }

    const layout = params.get('layout');
    if (layout && VALID_LAYOUTS.includes(layout as LayoutMode)) {
        state.layout = layout as LayoutMode;
    }

    const view = params.get('view');
    if (view && VALID_VIEWS.includes(view as ViewMode)) {
        state.view = view as ViewMode;
    }

    const commit = params.get('commit');
    if (commit && /^[a-f0-9]{7,40}$/i.test(commit)) {
        state.commit = commit.toLowerCase();
    }

    return state;
}

export function generateShareableUrl(state: ShareableState): string {
    const url = new URL(window.location.href);
    const params = new URLSearchParams();

    if (state.github) {
        params.set('github', state.github);
    } else if (state.gitlab) {
        params.set('gitlab', state.gitlab);
    } else if (state.bitbucket) {
        params.set('bitbucket', state.bitbucket);
    }

    if (state.theme && state.theme !== 'night') {
        params.set('theme', state.theme);
    }

    if (state.layout && state.layout !== 'vertical') {
        params.set('layout', state.layout);
    }

    // The studio is the default view, so only other views need saying.
    if (state.view && state.view !== 'poster') {
        params.set('view', state.view);
    }

    if (state.commit) {
        params.set('commit', state.commit.substring(0, 7));
    }

    url.hash = '';
    url.search = params.toString();
    return url.toString();
}

export async function copyToClipboard(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
        return false;
    } catch {
        return false;
    }
}
