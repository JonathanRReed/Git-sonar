/**
 * React hook for managing a spatial index (Quadtree) of graph nodes.
 * Provides O(log n) queries for viewport culling and hit testing.
 */

import { useMemo, useCallback } from 'react';
import { Quadtree, type Bounds } from './quadtree';
import type { PositionedNode } from '@lib/git/types';

export interface NodePosition {
    x: number;
    y: number;
    node: PositionedNode;
}

export interface SpatialIndexConfig {
    layoutMode: 'vertical' | 'horizontal' | 'radial';
    laneWidth: number;
    rowHeight: number;
    paddingLeft: number;
    paddingTop: number;
    radialStartRadius?: number;
    radialStep?: number;
    radialCenter?: { x: number; y: number };
}

export function useSpatialIndex(
    nodes: PositionedNode[],
    config: SpatialIndexConfig,
    enabled = true
) {
    // Build a map from node id to row index (newest at top = index 0) and track maxLane in one pass
    const { nodeRowMap, maxLane } = useMemo(() => {
        const map = new Map<string, number>();
        let laneMax = 0;
        if (!enabled || nodes.length === 0) return { nodeRowMap: map, maxLane: 0 };
        for (let i = nodes.length - 1, row = 0; i >= 0; i--, row++) {
            const node = nodes[i];
            map.set(node.id, row);
            if (node.lane > laneMax) laneMax = node.lane;
        }
        return { nodeRowMap: map, maxLane: laneMax };
    }, [nodes, enabled]);

    const getNodeWorldPos = useCallback((node: PositionedNode): { x: number; y: number } => {
        const rowIndex = nodeRowMap.get(node.id) ?? 0;
        const {
            layoutMode,
            laneWidth,
            rowHeight,
            paddingLeft,
            paddingTop,
            radialStartRadius = 150,
            radialStep = 40,
            radialCenter,
        } = config;

        if (layoutMode === 'horizontal') {
            return {
                x: paddingTop + rowIndex * rowHeight,
                y: paddingLeft + node.lane * laneWidth,
            };
        } else if (layoutMode === 'radial') {
            const totalLanes = maxLane + 1;
            const anglePerLane = (2 * Math.PI) / totalLanes;
            const angle = node.lane * anglePerLane - Math.PI / 2;
            const radius = radialStartRadius + rowIndex * radialStep;
            const center = radialCenter ?? { x: paddingLeft + 400, y: paddingTop + 300 };
            return {
                x: center.x + radius * Math.cos(angle),
                y: center.y + radius * Math.sin(angle),
            };
        }
        return {
            x: paddingLeft + node.lane * laneWidth,
            y: paddingTop + rowIndex * rowHeight,
        };
    }, [nodeRowMap, maxLane, config]);

    // Build both positionsMap and Quadtree in a single pass when enabled
    const { spatialIndex, positionsMap } = useMemo(() => {
        const map = new Map<string, { x: number; y: number }>();
        if (!enabled || nodes.length === 0) {
            return { spatialIndex: null, positionsMap: map };
        }

        const { laneWidth, rowHeight } = config;
        const padding = 500;
        let minX = -padding;
        let minY = -padding;
        let width: number;
        let height: number;

        if (config.layoutMode === 'horizontal') {
            width = nodes.length * rowHeight + padding * 2;
            height = (maxLane + 1) * laneWidth + padding * 2;
        } else if (config.layoutMode === 'radial') {
            const radialStartRadius = config.radialStartRadius ?? 150;
            const radialStep = config.radialStep ?? 40;
            const maxRadius = radialStartRadius + nodes.length * radialStep;
            const center = config.radialCenter ?? { x: config.paddingLeft + 400, y: config.paddingTop + 300 };
            minX = center.x - maxRadius - padding;
            minY = center.y - maxRadius - padding;
            width = maxRadius * 2 + padding * 2;
            height = maxRadius * 2 + padding * 2;
        } else {
            width = (maxLane + 1) * laneWidth + padding * 2;
            height = nodes.length * rowHeight + padding * 2;
        }

        const bounds: Bounds = { x: minX, y: minY, width, height };
        const qt = new Quadtree<PositionedNode>(bounds);

        for (const node of nodes) {
            const pos = getNodeWorldPos(node);
            map.set(node.id, pos);
            qt.insert(pos.x, pos.y, node);
        }

        return { spatialIndex: qt, positionsMap: map };
    }, [nodes, maxLane, config, getNodeWorldPos, enabled]);

    /**
     * Query nodes within a viewport (world coordinates)
     */
    const queryViewport = useCallback((viewport: Bounds): PositionedNode[] => {
        if (!spatialIndex) return [];
        
        // Add padding for node radius
        const paddedViewport: Bounds = {
            x: viewport.x - 50,
            y: viewport.y - 50,
            width: viewport.width + 100,
            height: viewport.height + 100,
        };

        return spatialIndex.queryRange(paddedViewport).map(item => item.data);
    }, [spatialIndex]);

    const hitTestWorld = useCallback((worldX: number, worldY: number, radius: number = 25): PositionedNode | null => {
        if (!spatialIndex) return null;
        return spatialIndex.queryRadius(worldX, worldY, radius);
    }, [spatialIndex]);

    const getPosition = useCallback((nodeId: string): { x: number; y: number } | null => {
        return positionsMap.get(nodeId) ?? null;
    }, [positionsMap]);

    return {
        queryViewport,
        hitTestWorld,
        getPosition,
        /** Get world position of a node (for use in render loop) */
        getNodeWorldPos,
        nodeRowMap,
        positionsMap,
        indexedCount: spatialIndex?.size() ?? 0,
    };
}
