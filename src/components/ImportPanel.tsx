import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type DragEvent, type SubmitEvent } from 'react';
import { formatMomentDate, makeMoment, useGraphStore } from '@lib/store/graph-store';
import { snapshotGraphAt } from '@lib/git/graph';
import type { RepoGraph } from '@lib/git/types';
import { cleanSourceName, parseRepoInput, repoDisplayName } from '@lib/utils/repo-name';
import { currentYear, githubLogin, profileYears } from '@lib/git/profile';
import { debugError } from '@lib/utils/debug';
import { canLoadMore } from '@lib/store/load-history';

const DEFAULT_MAX_COMMITS = 1000;
const SAMPLE_DEMO = 'showcase';
const SUGGESTED_REPOS = ['sveltejs/svelte', 'facebook/react', 'rust-lang/rust', 'torvalds/linux'];
/** Most dots the frame will draw, however large the history. */
const MAX_DOTS = 84;

/** One file from an opened folder (structurally matches import-git's GitFolderEntry). */
interface GitFolderEntry {
  path: string;
  read: () => Promise<ArrayBuffer>;
}

function asOfMoment(graph: RepoGraph): RepoGraph {
  const moment = useGraphStore.getState().moment;
  return moment ? snapshotGraphAt(graph, moment.untilMs) : graph;
}

/** Minimal shape of the File System Access API we use (not in every TS lib). */
interface DirHandle {
  kind: 'directory';
  name: string;
  getDirectoryHandle(name: string): Promise<DirHandle>;
  values(): AsyncIterable<DirHandle | FileHandle>;
}
interface FileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
}

/** Collect the files under a .git directory handle that history parsing needs. */
async function collectGitDir(gitDir: DirHandle): Promise<GitFolderEntry[]> {
  const entries: GitFolderEntry[] = [];
  const walk = async (dir: DirHandle, path: string): Promise<void> => {
    for await (const child of dir.values()) {
      const childPath = `${path}/${child.name}`;
      if (child.kind === 'file') {
        entries.push({ path: childPath, read: async () => (await child.getFile()).arrayBuffer() });
      } else {
        await walk(child, childPath);
      }
    }
  };
  for await (const child of gitDir.values()) {
    if (child.kind === 'file') {
      if (child.name === 'HEAD' || child.name === 'packed-refs') {
        entries.push({ path: `.git/${child.name}`, read: async () => (await child.getFile()).arrayBuffer() });
      }
    } else if (child.name === 'refs' || child.name === 'objects') {
      await walk(child, `.git/${child.name}`);
    }
  }
  return entries;
}

/** Deterministic spot for the nth commit dot: an outward spiral inside the mat. */
function dotPosition(i: number): { left: string; top: string; big: boolean } {
  const t = i / MAX_DOTS;
  const angle = t * Math.PI * 2 * 3.4;
  const radius = 5 + t * 37;
  const jitter = ((i * 7919) % 13) / 13 - 0.5;
  return {
    left: `${50 + Math.cos(angle) * radius * 0.92 + jitter * 3}%`,
    top: `${50 + Math.sin(angle) * radius * 0.66 + jitter * 2}%`,
    big: i % 9 === 4,
  };
}

const noSubscription = () => () => {};
function initialProfile() {
  const params = new URLSearchParams(window.location.search);
  return params.has('profile') ? githubLogin(params.get('profile') ?? '') ?? '' : null;
}

export function ImportPanel() {
  const {
    setGraph, setLoading, setError, setRepoPath, setAuthToken, setCurrentDemo, setSourceName, setImportStatus, setMoment,
    authToken, isLoading, error, importStatus, moment,
  } = useGraphStore();
  const [isDragging, setIsDragging] = useState(false);
  const prefill = useSyncExternalStore(noSubscription, initialProfile, () => null);
  const [mode, setProfileMode] = useState<boolean | null>(null);
  const [loginInput, setProfileInput] = useState<string | null>(null);
  const profileMode = mode ?? prefill !== null;
  const profileInput = loginInput ?? prefill ?? '';
  const [year, setYear] = useState(currentYear);
  const [repoUrl, setRepoUrl] = useState('');
  const [tokenInput, setTokenInput] = useState(authToken ?? '');
  const [showToken, setShowToken] = useState(false);
  // The day comes straight from the store, so the form always shows the cutoff
  // that will be applied. The label is typed here, and is dropped when the
  // moment is cleared from outside (Change repo) or replaced (a shared link).
  const momentDate = moment?.date ?? '';
  const [momentLabel, setMomentLabel] = useState(moment?.label ?? '');
  const [labelledMoment, setLabelledMoment] = useState(moment);
  if (moment !== labelledMoment) {
    setLabelledMoment(moment);
    if (!moment || moment.label !== momentLabel.trim()) setMomentLabel(moment?.label ?? '');
  }
  const [rememberToken, setRememberToken] = useState(() => {
    if (typeof window === 'undefined') return false;
    try {
      return Boolean(localStorage.getItem('git-sonar-auth-token'));
    } catch {
      return false;
    }
  });
  // While a local file is being read there is no commit count to report, so the
  // frame fills on a timer instead.
  const [pulse, setPulse] = useState(0);
  const fileRequest = useRef(0);
  const zipInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const [wasLoading, setWasLoading] = useState(isLoading);
  if (wasLoading !== isLoading) {
    setWasLoading(isLoading);
    setPulse(0);
  }

  useEffect(() => {
    if (!isLoading) return;
    const id = window.setInterval(() => setPulse((p) => p + 1), 140);
    return () => window.clearInterval(id);
  }, [isLoading]);

  function submitProfile(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    const login = githubLogin(profileInput);
    if (!login) {
      setError('Enter a GitHub username or profile link. Use Repository for a repo link.');
      return;
    }
    setProfileMode(true);
    setProfileInput(login);
    useGraphStore.getState().openProfile({ login, year });
  }

  const loadSample = useCallback(async () => {
    setLoading(true);
    setError(null);
    setImportStatus({ name: repoDisplayName(null, SAMPLE_DEMO), found: 0 });
    try {
      const { loadDemoDataset } = await import('@lib/demo-data');
      const graph = asOfMoment(await loadDemoDataset(SAMPLE_DEMO));
      setGraph(graph);
      setCurrentDemo(SAMPLE_DEMO);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the sample repo.');
    }
  }, [setGraph, setLoading, setError, setCurrentDemo, setImportStatus]);

  const importFromUrl = useCallback(
    async (rawUrl: string) => {
      if (!rawUrl.trim()) return;

      const login = githubLogin(rawUrl);
      if (login) {
        setProfileMode(true);
        setProfileInput(login);
        setError(null);
        return;
      }
      const { provider, path: url } = parseRepoInput(rawUrl);
      const name = repoDisplayName(url, null);
      setLoading(true);
      setError(null);
      setImportStatus({ name, found: 0 });

      try {
        const token = tokenInput.trim() || undefined;
        const imports = await import('@lib/git/import-git');
        const options = {
          maxCommits: DEFAULT_MAX_COMMITS,
          authToken: token,
          until: useGraphStore.getState().moment?.untilMs,
          onProgress: (found: number) => setImportStatus({ name, found }),
        };
        const graph = provider === 'gitlab'
          ? await imports.parseGitLabRepo(url, options)
          : provider === 'bitbucket'
            ? await imports.parseBitbucketRepo(url, options)
            : await imports.parseGitHubRepo(url, options);

        setAuthToken(token ?? null, rememberToken);
        setGraph(graph);
        setRepoPath(url, provider, canLoadMore(graph));
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not fetch that repo.');
      }
    },
    [tokenInput, rememberToken, setGraph, setLoading, setError, setRepoPath, setAuthToken, setImportStatus]
  );

  const handleSubmit = useCallback(
    (e: SubmitEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!repoUrl.trim()) {
        e.currentTarget.querySelector('input')?.focus();
        return;
      }
      void importFromUrl(repoUrl);
    },
    [importFromUrl, repoUrl]
  );

  const handleFile = useCallback(
    async (file: File) => {
      const request = ++fileRequest.current;
      const name = cleanSourceName(file.name);
      setLoading(true);
      setError(null);
      setImportStatus({ name, found: 0 });

      try {
        if (file.name.endsWith('.zip')) {
          const { parseGitZip } = await import('@lib/git/import-git');
          const graph = await parseGitZip(file);
          if (request !== fileRequest.current) return;
          setGraph(asOfMoment(graph));
          setSourceName(name);
        } else if (file.name.endsWith('.json')) {
          const { importFromFile } = await import('@lib/git/import-local');
          const graph = await importFromFile(file);
          if (request !== fileRequest.current) return;
          setGraph(asOfMoment(graph));
          setSourceName(name);
        } else {
          setError('That file is not a .zip. Zip the .git folder, or open the project folder instead.');
        }
      } catch (err) {
        if (request !== fileRequest.current) return;
        debugError('handleFile', err);
        setError(err instanceof Error ? err.message : 'Could not read that file.');
      }
    },
    [setGraph, setLoading, setError, setSourceName, setImportStatus]
  );

  const importFolder = useCallback(
    async (entries: GitFolderEntry[], folderName: string) => {
      const name = cleanSourceName(folderName);
      setLoading(true);
      setError(null);
      setImportStatus({ name, found: 0 });
      try {
        const { parseGitFolder } = await import('@lib/git/import-git');
        setGraph(asOfMoment(await parseGitFolder(entries)));
        setSourceName(name);
      } catch (err) {
        debugError('importFolder', err);
        setError(err instanceof Error ? err.message : 'Could not read that folder.');
      }
    },
    [setGraph, setLoading, setError, setSourceName, setImportStatus]
  );

  const openFolder = useCallback(async () => {
    const picker = (window as unknown as { showDirectoryPicker?: (o?: { mode?: 'read' }) => Promise<DirHandle> }).showDirectoryPicker;
    if (!picker) {
      folderInputRef.current?.click();
      return;
    }
    let dir: DirHandle;
    try {
      dir = await picker.call(window, { mode: 'read' });
    } catch {
      return; // the picker was dismissed
    }
    try {
      const gitDir = dir.name === '.git' ? dir : await dir.getDirectoryHandle('.git');
      setLoading(true);
      await importFolder(await collectGitDir(gitDir), dir.name === '.git' ? 'Local repo' : dir.name);
    } catch (err) {
      debugError('openFolder', err);
      setError('No .git folder found there. Pick the project folder that contains .git.');
    }
  }, [importFolder, setLoading, setError]);

  const handleFolderSelect = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (files.length === 0) return;
      const entries: GitFolderEntry[] = files.map((file) => ({
        path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
        read: () => file.arrayBuffer(),
      }));
      const root = entries[0].path.split('/')[0] ?? 'Local repo';
      await importFolder(entries, root);
    },
    [importFolder]
  );

  const handleZipSelect = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) await handleFile(file);
    },
    [handleFile]
  );

  const handleDrop = useCallback(
    async (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setIsDragging(false);
      const file = e.dataTransfer.files[0];
      if (file) await handleFile(file);
    },
    [handleFile]
  );

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragging(false);
  }, []);

  const found = importStatus?.found ?? 0;
  const dotCount = !isLoading ? 0 : found > 0 ? Math.min(MAX_DOTS, Math.ceil(found / 12)) : Math.min(MAX_DOTS, pulse);
  const dots = useMemo(() => Array.from({ length: MAX_DOTS }, (_, i) => dotPosition(i)), []);

  const labelTitle = isLoading ? importStatus?.name ?? 'Reading' : 'Your repo';
  const labelLine = !isLoading
    ? moment ? `Ready for a repo, as of ${formatMomentDate(moment)}` : 'Paste a link or open a folder'
    : found > 0
      ? `${found.toLocaleString()} commits found`
      : 'Reading commits';

  return (
    <div
      className={`desk ${isDragging ? 'desk--dragging' : ''}`}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
    >
      <div className="desk__ask">
        <div className="g-seg desk__source" role="group" aria-label="History source">
          <button type="button" disabled={isLoading} aria-pressed={!profileMode} onClick={() => { setProfileMode(false); setError(null); }}>Repository</button>
          <button type="button" disabled={isLoading} aria-pressed={profileMode} onClick={() => { setProfileMode(true); setError(null); }}>GitHub profile</button>
        </div>
        {profileMode ? <>
          <h1>Git Wrapped</h1>
          <form onSubmit={submitProfile} className="desk__profile">
            <label>GitHub username or profile link
              <input className="g-field" value={profileInput} onChange={e => setProfileInput(e.target.value)}
                placeholder="@username" autoCapitalize="off" autoComplete="off" spellCheck={false} disabled={isLoading} />
            </label>
            <label>Year
              <select className="g-field" value={year} onChange={e => setYear(Number(e.target.value))} disabled={isLoading}>
                {profileYears.map(y => <option key={y}>{y}</option>)}
              </select>
            </label>
            <button className="g-btn g-btn--red" disabled={isLoading}>Make Git Wrapped</button>
          </form>
          <p className="desk__meter">The first search covers up to 1,000 commits on public default branches.</p>
          <a className="desk__example" href="/app?demo=showcase&view=wrapped">See the sample repo's Wrapped</a>
        </> : <>
        <h1>Pick a repo to start.</h1>

        <label className="desk__field-label" htmlFor="repository-url">Repo link</label>
        <form className="desk__form" onSubmit={handleSubmit}>
          <input
            id="repository-url"
            name="repository-url"
            className="g-field"
            type="text"
            inputMode="url"
            autoComplete="url"
            autoCapitalize="off"
            spellCheck={false}
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder="GitHub, GitLab or Bitbucket URL"
            disabled={isLoading}
            aria-label="Repository URL"
          />
          <button type="submit" className="g-btn g-btn--red" disabled={isLoading} aria-busy={isLoading}>
            {isLoading ? 'Loading...' : 'Make poster'}
          </button>
        </form>

        <div className="desk__chips" role="group" aria-label="Public repos to try">
          <span>Or try</span>
          {SUGGESTED_REPOS.map((repo) => (
            <button key={repo} type="button" disabled={isLoading} onClick={() => { setRepoUrl(repo); void importFromUrl(repo); }}>
              {repo}
            </button>
          ))}
        </div>

        <div className="desk__alts">
          <button type="button" onClick={openFolder} disabled={isLoading}>
            <b>Open a folder on this computer</b>
            <span>No zipping needed &amp; works offline.</span>
          </button>
          <button type="button" onClick={loadSample} disabled={isLoading}>
            <b>Use the sample repo</b>
            <span>Project Atlas, 147 commits from 8 people.</span>
          </button>
        </div>

        <div className="desk__extras">
        <details className="desk__more desk__moment">
          <summary>{moment ? `Cutoff: ${formatMomentDate(moment)}` : 'Use an earlier date'}</summary>
          <div className="desk__more-body">
            <p>
              Cut off the history at a specific day, like launch day, a big release, or when the repo hit 1,000 stars.
            </p>
            <div className="desk__moment-row">
              <label>
                The day
                <input
                  className="g-field"
                  type="date"
                  name="moment-date"
                  value={momentDate}
                  disabled={isLoading}
                  onChange={(e) => setMoment(makeMoment(e.target.value, momentLabel))}
                />
              </label>
              <label>
                What happened
                <input
                  className="g-field"
                  type="text"
                  name="moment-label"
                  maxLength={80}
                  placeholder="Reached 1,000 stars"
                  value={momentLabel}
                  disabled={isLoading}
                  onChange={(e) => {
                    setMomentLabel(e.target.value);
                    setMoment(makeMoment(momentDate, e.target.value));
                  }}
                />
              </label>
            </div>
            <p>Git Sonar can't look up when a repo hit a certain star count, so you'll need to type the date in yourself. Leave it blank to use the latest commits.</p>
          </div>
        </details>

        <details className="desk__more">
          <summary>Private repo, rate limit, or a .git zip</summary>
          <div className="desk__more-body">
            <label htmlFor="repository-access-token">Access token</label>
            <div className="desk__token">
              <input
                id="repository-access-token"
                name="repository-access-token"
                className="g-field"
                type={showToken ? 'text' : 'password'}
                autoComplete="off"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="Optional"
                disabled={isLoading}
                aria-describedby="token-hint"
              />
              <button type="button" className="g-btn g-btn--line" onClick={() => setShowToken((prev) => !prev)} aria-label={showToken ? 'Hide token' : 'Show token'}>
                {showToken ? 'Hide' : 'Show'}
              </button>
            </div>
            <p id="token-hint">
              A GitHub or GitLab token raises the rate limit &amp; lets you load private repos. For Bitbucket use username:appPassword. The token is only sent to that provider.
            </p>
            <label className="desk__remember">
              <input name="remember-repository-token" type="checkbox" checked={rememberToken} onChange={(e) => setRememberToken(e.target.checked)} />
              Remember the token on this device
            </label>

            <button type="button" className="g-btn g-btn--line desk__zip" onClick={() => zipInputRef.current?.click()} disabled={isLoading}>
              Choose a .git zip
            </button>
            <p>
              You can also drop a zip anywhere on this page. To make one: <code>cd your-repo &amp;&amp; zip -r ../repo-git.zip .git</code>
            </p>
          </div>
        </details>
        </div>

        <p className="desk__meter">Open any repo to make a poster or Git Wrapped.</p>
        </>}
        <input
          ref={zipInputRef}
          id="repository-archive"
          name="repository-archive"
          type="file"
          accept=".zip,.json"
          onChange={handleZipSelect}
          aria-label="Repository archive"
          hidden
        />
        <input
          ref={folderInputRef}
          name="repository-folder"
          type="file"
          onChange={handleFolderSelect}
          aria-label="Repository folder"
          hidden
          {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
        />

        {error && (
          <p className="desk__error" role="alert">
            <span className="g-dot" aria-hidden="true" />
            {error}
          </p>
        )}
      </div>

      {profileMode && !isLoading ? <div className="desk__wall">
        <a className="g-frame" href="/app?demo=showcase&view=wrapped">
          <img src="/wrapped.svg" width="432" height="540" alt="Git Wrapped for the Project Atlas sample repo" />
        </a>
        <div className="g-label desk__label"><b>Project Atlas</b>Sample repo, 2022</div>
      </div> : <div className="desk__wall" aria-live="polite">
        <div className="g-frame g-frame--oak desk__frame">
          <div className={`g-mat desk__mat ${isLoading ? 'is-busy' : ''}`}>
            <em>{isDragging ? 'Drop the zip here' : 'No repo loaded yet'}</em>
            {dots.slice(0, dotCount).map((d, i) => (
              <i key={i} className={d.big ? 'is-big' : undefined} style={{ left: d.left, top: d.top }} />
            ))}
          </div>
        </div>
        <div className="g-label desk__label">
          <b>{labelTitle}</b>
          <span>{labelLine}</span>
        </div>
      </div>}
    </div>
  );
}
