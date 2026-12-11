import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useGraphStore } from '@lib/store/graph-store';
import { getRelativeTime } from '@lib/utils/formatting';
import type { FilterState } from './CommitSidebar';

const ITEM_HEIGHT = 64; // Height of each commit item in pixels
const OVERSCAN = 5; // Number of items to render outside viewport

/** Fuzzy match scoring (lower is better). */
function fuzzyScore(queryLower: string, text: string): number | null {
    const t = text.toLowerCase();
    if (t.includes(queryLower)) return 0;

    let qi = 0;
    let score = 0;
    let lastMatch = -1;

    for (let ti = 0; ti < t.length && qi < queryLower.length; ti++) {
        if (t[ti] === queryLower[qi]) {
            if (lastMatch >= 0) {
                score += ti - lastMatch - 1;
            } else {
                score += ti;
            }
            lastMatch = ti;
            qi++;
        }
    }

    return qi === queryLower.length ? score : null;
}

export interface CommitListProps {
    searchQuery?: string;
    filters?: FilterState;
}

export function VirtualCommitList({ searchQuery = '', filters }: CommitListProps) {
    const nodes = useGraphStore((s) => s.nodes);
    const selectedId = useGraphStore((s) => s.selectedId);
    const selectCommit = useGraphStore((s) => s.selectCommit);
    const graph = useGraphStore((s) => s.graph);
    const isVisible = useGraphStore((s) => s.viewMode === 'inspect' || s.viewMode === 'calendar');
    const deferredQuery = useDeferredValue(searchQuery);
    const containerRef = useRef<HTMLDivElement>(null);
    const [scrollTop, setScrollTop] = useState(0);
    const [containerHeight, setContainerHeight] = useState(0);

    const reversedNodes = useMemo(
        () => (isVisible && nodes.length > 0 ? [...nodes].reverse() : []),
        [isVisible, nodes]
    );

    const filteredNodes = useMemo(() => {
        if (!isVisible) return [];
        let result = reversedNodes;
        
        if (filters?.authorFilter) {
            const targetAuthor = filters.authorFilter.toLowerCase();
            result = result.filter(node => 
                node.commit.authorName.toLowerCase() === targetAuthor
            );
        }
        
        if (filters?.dateRange.start) {
            const start = filters.dateRange.start;
            result = result.filter(node => node.commit.authoredAt >= start);
        }
        if (filters?.dateRange.end) {
            // Add one day to include the end date
            const endOfDay = filters.dateRange.end + 24 * 60 * 60 * 1000;
            result = result.filter(node => node.commit.authoredAt <= endOfDay);
        }
        
        if (filters?.branchFilter && graph) {
            const branchHead = graph.heads.get(filters.branchFilter);
            if (branchHead) {
                const branchCommitIds = new Set<string>();
                const visited = new Set<string>();
                const queue = [branchHead];
                let qHead = 0;
                
                while (qHead < queue.length && branchCommitIds.size < 10000) {
                    const sha = queue[qHead++];
                    if (visited.has(sha)) continue;
                    visited.add(sha);
                    branchCommitIds.add(sha);
                    
                    const commit = graph.commits.get(sha);
                    if (commit) {
                        for (const parent of commit.parents) {
                            if (!visited.has(parent)) {
                                queue.push(parent);
                            }
                        }
                    }
                }
                
                result = result.filter(node => branchCommitIds.has(node.id));
            }
        }
        
        const query = deferredQuery.trim().toLowerCase();
        if (!query) return result;

        const scored: Array<{ node: typeof result[number]; score: number }> = [];
        for (const node of result) {
            const s1 = fuzzyScore(query, node.commit.messageSubject);
            const s2 = fuzzyScore(query, node.commit.authorName);
            const s3 = fuzzyScore(query, node.id);
            let best = Infinity;
            if (s1 !== null && s1 < best) best = s1;
            if (s2 !== null && s2 < best) best = s2;
            if (s3 !== null && s3 < best) best = s3;
            if (best < Infinity) scored.push({ node, score: best });
        }
        scored.sort((a, b) => a.score - b.score);

        return scored.map((item) => item.node);
    }, [isVisible, reversedNodes, deferredQuery, filters, graph]);

    const startIndex = Math.max(0, Math.floor(scrollTop / ITEM_HEIGHT) - OVERSCAN);
    const endIndex = Math.min(
        filteredNodes.length,
        Math.ceil((scrollTop + containerHeight) / ITEM_HEIGHT) + OVERSCAN
    );
    const visibleNodes = filteredNodes.slice(startIndex, endIndex);

    const totalHeight = filteredNodes.length * ITEM_HEIGHT;

    const handleScroll = useCallback(() => {
        if (containerRef.current) {
            setScrollTop(containerRef.current.scrollTop);
        }
    }, []);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        const resizeObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
                setContainerHeight(entry.contentRect.height);
            }
        });

        resizeObserver.observe(container);
        setContainerHeight(container.clientHeight);

        return () => resizeObserver.disconnect();
    }, []);

    useEffect(() => {
        if (!selectedId || !containerRef.current) return;

        const index = filteredNodes.findIndex(n => n.id === selectedId);
        if (index === -1) return;

        const itemTop = index * ITEM_HEIGHT;
        const itemBottom = itemTop + ITEM_HEIGHT;
        const viewTop = containerRef.current.scrollTop;
        const viewBottom = viewTop + containerHeight;

        if (itemTop < viewTop) {
            containerRef.current.scrollTop = itemTop;
        } else if (itemBottom > viewBottom) {
            containerRef.current.scrollTop = itemBottom - containerHeight;
        }
    }, [selectedId, filteredNodes, containerHeight]);

    const activeDescendant = selectedId ? `commit-option-${selectedId}` : undefined;

    return (
        <div
            ref={containerRef}
            className="virtual-commit-list"
            onScroll={handleScroll}
            id="commit-list"
            role="listbox"
            aria-label="Commit list"
            aria-activedescendant={activeDescendant}
        >
            <div 
                className="virtual-commit-list__spacer"
                style={{ height: totalHeight }}
            >
                <div 
                    className="virtual-commit-list__items"
                    style={{ transform: `translateY(${startIndex * ITEM_HEIGHT}px)` }}
                >
                    {visibleNodes.map((node) => {
                        const isSelected = node.id === selectedId;
                        const isMerge = node.commit.parents.length > 1;

                        return (
                            <div
                                key={node.id}
                                id={`commit-option-${node.id}`}
                                className={`commit-item ${isSelected ? 'commit-item--selected' : ''}`}
                                onClick={() => selectCommit(node.id)}
                                style={{ height: ITEM_HEIGHT }}
                                role="option"
                                tabIndex={isSelected ? 0 : -1}
                                onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        selectCommit(node.id);
                                    }
                                }}
                                aria-selected={isSelected}
                                aria-label={`${node.commit.messageSubject} by ${node.commit.authorName}`}
                            >
                                <div className={`commit-item__dot ${isMerge ? 'commit-item__dot--merge' : ''}`} />
                                <div className="commit-item__content">
                                    <div className="commit-item__message">
                                        {node.commit.messageSubject.slice(0, 60)}
                                        {node.commit.messageSubject.length > 60 ? '...' : ''}
                                    </div>
                                    <div className="commit-item__meta">
                                        <span className="commit-item__sha">{node.id.slice(0, 7)}</span>
                                        <span className="commit-item__author">{node.commit.authorName}</span>
                                        <span className="commit-item__time">{getRelativeTime(node.commit.authoredAt)}</span>
                                    </div>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>

            {filteredNodes.length === 0 && searchQuery && (
                <div className="commit-list__empty">
                    No commits match “{searchQuery}”
                </div>
            )}

            <style>{`
                .virtual-commit-list {
                    flex: 1;
                    overflow-y: auto;
                    overflow-x: hidden;
                    padding: 0.35rem;
                }

                .virtual-commit-list__spacer {
                    position: relative;
                }

                .virtual-commit-list__items {
                    position: absolute;
                    top: 0;
                    left: 0;
                    right: 0;
                }

                .commit-item {
                    display: flex;
                    align-items: flex-start;
                    gap: 0.75rem;
                    padding: 0.6rem 0.75rem;
                    border-radius: 0.75rem;
                    cursor: pointer;
                    transition: background 0.16s ease, transform 0.16s ease;
                    box-sizing: border-box;
                }

                .commit-item:hover {
                    background: rgba(var(--rp-text-rgb), 0.045);
                }

                .commit-item:focus-visible {
                    outline: 2px solid var(--rp-foam);
                    outline-offset: -2px;
                }

                .commit-item--selected {
                    background: rgba(217, 43, 37, 0.12);
                    box-shadow: inset 0 0 0 1px rgba(217, 43, 37, 0.28);
                }

                .commit-item__dot {
                    width: 10px;
                    height: 10px;
                    border-radius: 50%;
                    background: var(--rp-foam);
                    margin-top: 0.25rem;
                    flex-shrink: 0;
                    box-shadow: 0 0 0 5px rgba(var(--rp-text-rgb), 0.08);
                }

                .commit-item__dot--merge {
                    background: var(--rp-gold);
                    border-radius: 3px;
                    box-shadow: 0 0 0 5px rgba(217, 43, 37, 0.08);
                }

                .commit-item__content {
                    flex: 1;
                    min-width: 0;
                }

                .commit-item__message {
                    font-size: 0.85rem;
                    color: var(--rp-text);
                    font-weight: 700;
                    white-space: nowrap;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    margin-bottom: 0.25rem;
                }

                .commit-item__meta {
                    display: flex;
                    flex-wrap: wrap;
                    gap: 0.5rem;
                    row-gap: 0.2rem;
                    font-size: 0.75rem;
                    color: var(--rp-muted);
                    min-width: 0;
                }

                .commit-item__sha {
                    font-family: 'JetBrains Mono', monospace;
                    color: var(--rp-subtle);
                    white-space: nowrap;
                }

                .commit-item__author {
                    min-width: 0;
                    max-width: 100%;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                }

                .commit-item__time {
                    white-space: nowrap;
                }

                .commit-list__empty {
                    padding: 2rem 1rem;
                    text-align: center;
                    color: var(--rp-muted);
                    font-size: 0.9rem;
                }
            `}</style>
        </div>
    );
}
