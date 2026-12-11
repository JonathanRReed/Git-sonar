import type { YearSummary } from './year';

export const inks = {
    Eclipse: { paper: '#11102b', text: '#fff3dd', colors: ['#ff5960', '#ff9860', '#fee67e', '#63ecd2', '#68bbff', '#a18aff', '#ff7fc4'] },
    Poppy: { paper: '#fff4df', text: '#301929', colors: ['#cb143f', '#ff5636', '#df8c0d', '#009381', '#1954b7', '#703d97', '#b22576'] },
    Tide: { paper: '#002f37', text: '#f1ffcf', colors: ['#fff990', '#c6f957', '#68ed99', '#51f6dc', '#7bcdfd', '#abacff', '#ffbfab'] },
};

export type YearInk = keyof typeof inks;
export type YearSource = 'Public GitHub' | 'Sample repo' | 'Local repo' | 'GitHub repo' | 'GitLab repo' | 'Bitbucket repo';

export interface PrintOptions {
    ink: YearInk;
    art: boolean;
    source: YearSource;
    singleAuthor: boolean;
    partial: boolean;
}

const turn = 2 * Math.PI;
const MONTH_STARTS_COMMON = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
const MONTH_STARTS_LEAP = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];

function point(angle: number, radius: number) {
    return `${(540 + Math.sin(angle) * radius).toFixed(1)} ${(641 - Math.cos(angle) * radius).toFixed(1)}`;
}

/** A calendar of curved spokes. Each starts at midnight UTC, with January at the top. */
function corona(data: YearSummary, { ink, art }: PrintOptions) {
    const { colors, text } = inks[ink];
    const totalDays = data.days.length;
    const marks: string[] = [];
    const scale = Math.log1p(data.peakCount) || 1;
    const inner = art ? 56 : 157;
    const twist = art ? 1.85 : 0.84;
    const twist2 = twist * 0.74;
    for (let i = 0; i < totalDays; i++) {
        const t = i / totalDays;
        const a = turn * t;
        const dayCount = data.days[i];
        const value = dayCount ? Math.log1p(dayCount) / scale : 0;
        const color = colors[Math.floor(t * colors.length)];
        const length = 275 + 53 * Math.sin(5 * a) + 31 * Math.cos(3 * a);
        const r = value ? 315 + 150 * value : length;
        const path = `M${point(a, inner)} C${point(a + twist, 262)} ${point(a + twist2, length + 79)} ${point(a, r)}`;
        marks.push(`<path d="${path}" stroke="${color}" stroke-width="${value ? 2.6 + value * 2.6 : 1.6}" opacity="${value ? 0.96 : 0.33}"/>`);
        if (value) marks.push(`<circle transform="translate(${point(a, r)})" r="${3 + value * 3}" fill="${color}"/>`);
    }
    const monthStarts = totalDays === 366 ? MONTH_STARTS_LEAP : MONTH_STARTS_COMMON;
    for (let i = 0; i < 12; i++) {
        const angle = (turn * monthStarts[i]) / totalDays;
        marks.push(`<path d="M${point(angle, 487)} L${point(angle, 500)}" stroke="${text}" stroke-width="3"/>`);
    }
    return `<g fill="none" stroke-linecap="round">${marks.join('')}</g>`;
}

const printCache = new WeakMap<YearSummary, Map<string, string>>();

/** Only aggregate values and fixed labels reach either download, including SVG metadata. */
export function yearPrint(data: YearSummary, options: PrintOptions): string {
    const key = `${options.ink}|${options.art ? 1 : 0}|${options.source}|${options.singleAuthor ? 1 : 0}|${options.partial ? 1 : 0}`;
    let byKey = printCache.get(data);
    const cached = byKey?.get(key);
    if (cached !== undefined) return cached;

    const { text, paper, colors } = inks[options.ink];
    const { art, source, singleAuthor, partial } = options;
    const scope = [source, singleAuthor ? 'One author' : 'All authors', partial ? 'Partial' : 'Loaded commits'].join(' · ');
    const metrics = [
        [data.count.toLocaleString('en-US'), data.count === 1 ? 'commit' : 'commits'],
        [data.active, data.active === 1 ? 'active day' : 'active days'],
        [data.streak, 'day streak'],
    ];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="2160" height="2700" viewBox="0 0 1080 1350">
    <rect width="1080" height="1350" fill="${paper}"/>
    <g font-family="Arial, sans-serif" fill="${text}">
    <circle cx="77" cy="76" r="15" fill="${colors[0]}"/>
    <text x="110" y="90" font-size="43" font-weight="700" letter-spacing="-2">Git Sonar</text>
    <text x="1018" y="90" text-anchor="end" font-size="62" font-family="Georgia, serif" font-style="italic">${art ? data.year : 'Git Wrapped'}</text>
    ${corona(data, options)}
    ${art ? '' : `<text x="534" y="674" text-anchor="middle" font-size="106" letter-spacing="-7" font-weight="700">${data.year}</text>`}
    <path d="M62 1169 H1018" stroke="${text}" stroke-width="2" opacity=".45"/>
    ${art
        ? `<text x="62" y="1250" font-size="62" font-family="Georgia, serif" font-style="italic">Corona</text>
        <text x="1018" y="1250" font-size="40" text-anchor="end">${data.active} / ${data.days.length} days active</text>`
        : metrics.map(([n, label], i) => `<text x="${62 + i * 328}" y="1248" font-size="68" font-weight="700" letter-spacing="-3">${n}</text>
        <text x="${62 + i * 328}" y="1286" font-size="32">${label}</text>`).join('')}
    <text x="62" y="1330" font-size="29" letter-spacing="0.5" font-family="monospace">${scope} · UTC</text>
    </g></svg>`;

    if (!byKey) {
        byKey = new Map();
        printCache.set(data, byKey);
    }
    byKey.set(key, svg);
    return svg;
}
