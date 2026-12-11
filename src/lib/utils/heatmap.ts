import type { PositionedNode } from '@lib/git/types';

/**
 * Calculate heatmap intensities for nodes based on commit activity
 * Uses a time-based sliding window to measure activity density
 * 
 * @param nodes - Positioned nodes from the graph
 * @param windowMs - Time window in milliseconds (default: 7 days)
 * @returns Map of node ID to intensity value (0-1)
 */
export function calculateHeatmapIntensities(
    nodes: PositionedNode[],
    windowMs = 7 * 24 * 60 * 60 * 1000 // 7 days
): Map<string, number> {
    const intensities = new Map<string, number>();

    if (nodes.length === 0) return intensities;

    const nodesByTime = [...nodes].sort(
        (a, b) => a.commit.authoredAt - b.commit.authoredAt
    );

    const halfWindow = windowMs / 2;
    let left = 0;
    let right = 0;
    let maxCount = 1;

    for (let i = 0; i < nodesByTime.length; i++) {
        const node = nodesByTime[i];
        const time = node.commit.authoredAt;
        if (!Number.isFinite(time)) {
            intensities.set(node.id, 0);
            continue;
        }
        const windowStart = time - halfWindow;
        const windowEnd = time + halfWindow;

        while (left < nodesByTime.length && nodesByTime[left].commit.authoredAt < windowStart) {
            left++;
        }
        while (right < nodesByTime.length && nodesByTime[right].commit.authoredAt <= windowEnd) {
            right++;
        }

        const count = Math.max(0, right - left);
        intensities.set(node.id, count);
        if (count > maxCount) maxCount = count;
    }

    for (const [id, count] of intensities) {
        intensities.set(id, count / maxCount);
    }

    return intensities;
}

/**
 * Get heatmap color based on intensity value
 * Uses a gradient from cool (blue) to hot (red)
 * 
 * @param intensity - Value from 0 to 1
 * @param _baseColor - Optional base color reserved for custom heatmap themes
 * @returns Hex color string
 */
export function getHeatmapColor(intensity: number, _baseColor?: string): string {
    const t = Math.max(0, Math.min(1, intensity));
    
    // Color stops: blue -> cyan -> green -> yellow -> orange -> red
    const stops = [
        { pos: 0, r: 49, g: 116, b: 143 },      // pine/blue
        { pos: 0.25, r: 156, g: 207, b: 216 },   // foam/cyan
        { pos: 0.5, r: 163, g: 190, b: 140 },    // green
        { pos: 0.75, r: 246, g: 193, b: 119 },   // gold
        { pos: 1, r: 235, g: 111, b: 146 },      // love/red
    ];

    let lower = stops[0];
    let upper = stops[stops.length - 1];

    for (let i = 0; i < stops.length - 1; i++) {
        if (t >= stops[i].pos && t <= stops[i + 1].pos) {
            lower = stops[i];
            upper = stops[i + 1];
            break;
        }
    }

    const range = upper.pos - lower.pos;
    const localT = range > 0 ? (t - lower.pos) / range : 0;

    const r = Math.round(lower.r + (upper.r - lower.r) * localT);
    const g = Math.round(lower.g + (upper.g - lower.g) * localT);
    const b = Math.round(lower.b + (upper.b - lower.b) * localT);

    return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

/**
 * Calculate heatmap intensities by author activity
 * Nodes are colored based on how active the author was during that period
 * 
 * @param nodes - Positioned nodes from the graph
 * @returns Map of node ID to intensity value (0-1)
 */
export function calculateAuthorHeatmapIntensities(
    nodes: PositionedNode[]
): Map<string, number> {
    const intensities = new Map<string, number>();

    if (nodes.length === 0) return intensities;

    // Count commits per author (using name as identifier)
    const authorCounts = new Map<string, number>();
    for (const node of nodes) {
        const author = node.commit.authorName;
        authorCounts.set(author, (authorCounts.get(author) || 0) + 1);
    }

    let maxCount = 1;
    for (const count of authorCounts.values()) {
        if (count > maxCount) maxCount = count;
    }

    for (const node of nodes) {
        const author = node.commit.authorName;
        const count = authorCounts.get(author) || 0;
        intensities.set(node.id, count / maxCount);
    }

    return intensities;
}
