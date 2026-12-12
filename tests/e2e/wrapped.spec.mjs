import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { zipSync, zlibSync, strToU8 } from 'fflate';
import sharp from 'sharp';

const button = (page, name) => page.getByRole('button', { name, exact: true });
const sha = n => n.toString(16).padStart(40, '0');
const hit = (id, year, repo = 1) => ({
    sha: sha(id), author: { login: 'example-test' },
    repository: { id: repo, private: false, full_name: 'example-test/hidden-name' },
    commit: { author: { date: `${year}-01-0${id}T00:00:00Z`, email: 'user@example.org' }, message: 'hidden-subject' },
});

async function download(page, label) {
    const [file] = await Promise.all([page.waitForEvent('download'), button(page, label).click()]);
    return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

test('a profile draws anonymous art and changes year without using stored repo credentials', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => sessionStorage.setItem('git-sonar-auth-token', 'synthetic-placeholder'));
    const queries = [];
    await page.route('https://api.github.com/**', route => {
        const req = route.request();
        expect(req.headers().authorization).toBeUndefined();
        const url = new URL(req.url());
        expect(url.pathname).toBe('/search/commits');
        const q = url.searchParams.get('q');
        queries.push(q);
        const items = q.includes('2024-') ? [hit(1, 2024), hit(2, 2024, 2), hit(3, 2024)] : [hit(1, 2023)];
        return route.fulfill({ json: { total_count: items.length, incomplete_results: items.length === 1, items } });
    });
    await page.goto('/');
    await page.getByRole('link', { name: /Make Git Wrapped/ }).click();
    await page.getByLabel('GitHub username or profile link').fill('https://github.com/example-test/');
    await page.getByRole('combobox', { name: 'Year', exact: true }).selectOption('2024');
    await button(page, 'Make Git Wrapped').click();
    await expect(page.locator('.wrap__count')).toHaveText('3 commits in 2 repos');
    await expect(page.locator('.wrap')).toContainText('3 days');
    await button(page, 'Art print').click();
    await button(page, 'Tide').click();
    const art = await download(page, 'Save SVG');
    expect(art.name).toBe('git-art-2024.svg');
    expect(art.bytes.toString()).toContain('Public GitHub · One author');
    expect(art.bytes.toString()).not.toMatch(/hidden-name|hidden-subject|example-test|user@|synthetic-placeholder/);
    await page.getByRole('combobox', { name: 'Review year' }).selectOption('2023');
    await expect(page.locator('.wrap__count')).toHaveText('1 commit in 1 repo');
    await expect(page.locator('.wrap__warning')).toContainText('Partial history');
    expect(queries).toEqual(['author:example-test author-date:2024-01-01..2024-12-31', 'author:example-test author-date:2023-01-01..2023-12-31']);
    await button(page, 'Share card').click();
    const png = await download(page, 'Download PNG');
    expect(png.name).toBe('git-wrapped-2023.png');
    expect(await sharp(png.bytes).metadata()).toMatchObject({ width: 2160, height: 2700 });
    expect(page.url()).not.toMatch(/hidden-name|example-test|synthetic-placeholder/);
    await button(page, 'Change profile').click();
    await page.setViewportSize({ width: 1280, height: 840 });
    const desk = page.locator('#import-container');
    await expect(desk).toBeVisible();
    expect(await desk.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await button(page, 'Repository').click();
    await expect(page.getByLabel('Repository URL')).toBeVisible();
});

test('rate limits and empty searches do not produce a share card', async ({ page }) => {
    let count = 0;
    await page.route('https://api.github.com/**', route => ++count === 1
        ? route.fulfill({ status: 429 }) : route.fulfill({ json: { total_count: 0, items: [], incomplete_results: false } }));
    await page.goto('/app?profile');
    await page.getByLabel('GitHub username or profile link').fill('@example-test');
    await button(page, 'Make Git Wrapped').click();
    await expect(page.getByRole('alert')).toContainText('limited');
    await button(page, 'Retry').click();
    await expect(page.locator('.wrap')).toContainText('No public commits found');
    await expect(button(page, 'Download PNG')).toHaveCount(0);
});

for (const [provider, domain] of [['github', 'api.github.com'], ['gitlab', 'gitlab.com'], ['bitbucket', 'api.bitbucket.org']]) {
    test(`${provider} repository reviews distinguish all authors and individual names by year`, async ({ page }) => {
        const records = ['Ada', 'Grace', 'Ada'].map((name, i) => {
            const date = i < 2 ? '2024-02-01T00:00:00Z' : '2023-12-01T00:00:00Z';
            const id = sha(i + 1);
            const message = 'hidden-subject';
            if (provider === 'github') return { sha: id, parents: [], commit: { message, author: { name, date } } };
            if (provider === 'gitlab') return { id, title: message, message, author_name: name, created_at: date, parent_ids: [] };
            return { hash: id, date, author: { raw: name + ' <user@example.org>' }, message, parents: [] };
        });
        await page.route(`https://${domain}/**`, route => {
            const path = new URL(route.request().url()).pathname;
            if (/\/(branches|commits)$/.test(path)) {
                const values = path.endsWith('/branches') ? [] : records;
                return route.fulfill({ json: provider === 'bitbucket' ? { values } : values });
            }
            return route.fulfill({ json: { default_branch: 'main', mainbranch: { name: 'main' } } });
        });
        await page.goto(`/app?${provider}=example-test/project`);
        await button(page, 'Wrapped').click();
        await expect(page.locator('.wrap__count')).toHaveText('2 commits');
        await page.getByRole('combobox', { name: 'Author name' }).selectOption('Grace');
        await expect(page.locator('.wrap__count')).toHaveText('1 commit');
        const card = (await download(page, 'Save SVG')).bytes.toString();
        expect(card).toContain('One author');
        expect(card).not.toMatch(/project|hidden-subject|user@|Grace|Ada/);
        await page.getByRole('combobox', { name: 'Review year' }).selectOption('2023');
        await expect(page.locator('.wrap')).toContainText('No dated commits');
        await page.getByRole('combobox', { name: 'Author name' }).selectOption('');
        await expect(page.locator('.wrap__count')).toHaveText('1 commit');
        await button(page, 'Poster').click();
        await expect(page.locator('.ps-canvas')).toBeVisible();
    });
}

test('Wrapped resumes both sides of an interrupted merge and removes the partial label', async ({ page }) => {
    const history = (n, parents) => ({
        sha: sha(n), parents: parents.map(id => ({ sha: sha(id) })),
        commit: { message: 'example', author: { name: 'Ada', date: '2024-01-01T00:00:00Z' } },
    });
    const resumed = [];
    await page.route('https://api.github.com/**', route => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith('/branches')) {
            return route.fulfill({ json: [{ name: 'main', commit: { sha: sha(102) } }] });
        }
        if (!url.pathname.endsWith('/commits')) return route.fulfill({ json: { default_branch: 'main' } });
        const start = url.searchParams.get('sha');
        if (start) {
            resumed.push(start);
            return route.fulfill({ json: [history(parseInt(start, 16), [])] });
        }
        if (url.searchParams.get('page') === '2') return route.fulfill({ status: 429 });
        const records = Array.from({ length: 100 }, (_, i) => history(102 - i, i === 99 ? [2, 1] : [101 - i]));
        return route.fulfill({ json: records });
    });
    await page.goto('/app?github=example-test/project&view=wrapped');
    await expect(page.locator('.wrap__count')).toHaveText('100 commits');
    await expect(page.locator('.wrap__warning')).toContainText('Partial history');
    expect((await download(page, 'Save SVG')).bytes.toString()).toContain('Partial');
    page.once('dialog', dialog => dialog.accept());
    await button(page.locator('.wrap'), 'Load more history').click({ timeout: 4000 });
    await expect(page.locator('.wrap__count')).toHaveText('102 commits');
    expect(resumed.sort()).toEqual([sha(1), sha(2)]);
    await expect(page.locator('.wrap__warning')).toHaveCount(0);
    expect((await download(page, 'Save SVG')).bytes.toString()).not.toContain('Partial');
});

test('a local zip produces a review without sending or exporting repo identifiers', async ({ page }) => {
    const body = 'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor Ada <user@example.org> 1700000000 +0000\ncommitter Ada <user@example.org> 1700000000 +0000\n\nhidden-subject\n';
    const raw = strToU8(`commit ${body.length}\0${body}`);
    const id = createHash('sha1').update(raw).digest('hex');
    const buffer = Buffer.from(zipSync({
        '.git/HEAD': strToU8('ref: refs/heads/main\n'),
        '.git/refs/heads/main': strToU8(id),
        [`.git/objects/${id.slice(0, 2)}/${id.slice(2)}`]: zlibSync(raw),
    }));
    const requests = [];
    page.on('request', req => requests.push(req.url() + (req.postData() || '')));
    await page.goto('/app');
    await page.waitForLoadState('networkidle');
    await page.getByLabel('Repository archive').setInputFiles({ name: 'private-project.zip', mimeType: 'application/zip', buffer });
    await button(page, 'Wrapped').click();
    await expect(page.locator('.wrap__count')).toHaveText('1 commit');
    const card = await download(page, 'Save SVG');
    expect(card.name).toBe('git-wrapped-2023.svg');
    expect(card.bytes.toString()).toContain('Local repo');
    expect(card.bytes.toString() + requests.join('\n') + page.url()).not.toMatch(/private-project|user@example|hidden-subject|Ada/);
});

test('an active profile exceeding 1,000 commits extends via opt-in bounded date windows without leaking secrets', async ({ page }) => {
    await page.addInitScript(() => sessionStorage.setItem('git-sonar-auth-token', 'synthetic-placeholder'));
    const allCommits = [
        ...Array.from({ length: 1000 }, (_, i) => ({
            sha: sha(i + 1),
            author: { login: 'active-dev' },
            repository: { id: 1, private: false, full_name: 'active-dev/secret-repo' },
            commit: { author: { date: `2024-03-${String((i % 28) + 1).padStart(2, '0')}T12:00:00Z`, email: 'secret@example.org' }, message: 'secret-msg' },
        })),
        ...Array.from({ length: 120 }, (_, i) => ({
            sha: sha(1001 + i),
            author: { login: 'active-dev' },
            repository: { id: 2, private: false, full_name: 'active-dev/secret-two' },
            commit: { author: { date: `2024-01-${String((i % 28) + 1).padStart(2, '0')}T12:00:00Z`, email: 'secret@example.org' }, message: 'secret-msg' },
        })),
    ];
    let searchCalls = 0;
    await page.route('https://api.github.com/**', route => {
        const req = route.request();
        expect(req.headers().authorization).toBeUndefined();
        searchCalls++;
        const url = new URL(req.url());
        const q = url.searchParams.get('q') ?? '';
        const [, lo, hi] = q.match(/author-date:(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})/);
        const pg = Number(url.searchParams.get('page') ?? '1');
        const matched = allCommits.filter(c => {
            const d = c.commit.author.date.slice(0, 10);
            return d >= lo && d <= hi;
        });
        return route.fulfill({ json: { total_count: matched.length, incomplete_results: false, items: matched.slice((pg - 1) * 100, pg * 100) } });
    });

    await page.goto('/app?profile=active-dev');
    await page.getByRole('combobox', { name: 'Year', exact: true }).selectOption('2024');
    await button(page, 'Make Git Wrapped').click();
    await expect(page.locator('.wrap__count')).toHaveText('1,000 commits in 1 repo');
    await expect(page.locator('.wrap__warning')).toContainText('1,000');
    expect(searchCalls).toBe(10);

    // Opt in to bounded date-window pagination
    await page.getByRole('button', { name: /Search older dates/ }).click();
    await expect(page.locator('.wrap__count')).toHaveText('1,120 commits in 2 repos');
    await expect(page.locator('.wrap__warning')).toHaveCount(0);

    // Repeated downloads remain clean and leak no identifiers
    const svg = await download(page, 'Save SVG');
    expect(svg.bytes.toString()).toContain('Public GitHub · One author · Loaded commits');
    expect(svg.bytes.toString()).not.toMatch(/active-dev|secret-repo|secret-two|secret-msg|secret@|synthetic-placeholder/);
    const png1 = await download(page, 'Download PNG');
    const png2 = await download(page, 'Download PNG');
    expect(png1.bytes.equals(png2.bytes)).toBe(true);
});
