import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { BRAND } from '../src/lib/brand';

const repoRoot = process.cwd();

test('SiteHead emits required Open Graph tags and name-based Twitter Card tags', () => {
	const head = readFileSync(join(repoRoot, 'src/components/site/SiteHead.astro'), 'utf8');
	for (const prop of ['og:type', 'og:url', 'og:title', 'og:description', 'og:image']) {
		expect(head).toContain(`property="${prop}"`);
	}
	for (const name of ['twitter:card', 'twitter:title', 'twitter:description', 'twitter:image']) {
		expect(head).toContain(`name="${name}"`);
	}
	expect(head).not.toContain('property="twitter:');
});

test('home page JSON-LD keeps valid SoftwareApplication markup without FAQ or fabricated ratings', () => {
	const html = readFileSync(join(repoRoot, 'src/pages/index.astro'), 'utf8');
	const blocks = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)];
	expect(blocks).toHaveLength(1);

	const data = JSON.parse(blocks[0][1]) as Record<string, unknown>;
	expect(data['@context']).toBe('https://schema.org');
	expect(data['@type']).toBe('SoftwareApplication');
	expect(data.name).toBe('Git Sonar');
	expect(data.author).toEqual({
		'@type': 'Person',
		'@id': BRAND.authorId,
		name: BRAND.author,
		url: BRAND.authorUrl,
	});
	expect(data.offers).toEqual({ '@type': 'Offer', price: '0', priceCurrency: 'USD' });
	expect(html).not.toContain('"@type": "FAQPage"');
	expect('aggregateRating' in data).toBe(false);
	expect('review' in data).toBe(false);
});
