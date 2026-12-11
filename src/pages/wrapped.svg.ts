import { buildShowcaseGraph } from '@lib/demo-data/showcase';
import { summarizeYear } from '@lib/art/year';
import { yearPrint } from '@lib/art/year-print';

/** Static gallery sample drawn by the same code as the studio download. */
export function GET() {
    const dates = Array.from(buildShowcaseGraph().commits.values(), c => c.authoredAt);
    const svg = yearPrint(summarizeYear(2022, dates), {
        ink: 'Eclipse', source: 'Sample repo', partial: false, singleAuthor: false, art: false,
    });
    return new Response(svg, { headers: { 'Content-Type': 'image/svg+xml' } });
}
