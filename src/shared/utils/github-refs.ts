/**
 * Turns GitHub references in agent markdown into real links before render.
 *
 * Agents often write `#5339`, `Parcha-ai/agentrun#5671` or a bare commit SHA
 * as plain text or inline code. When the message names exactly one GitHub
 * repository (a github.com URL, an `owner/repo#N` ref, or an inline-code
 * `owner/repo`), bare `#N` refs and commit SHAs in inline code are linked to
 * that repository. Explicit `owner/repo#N` refs are always linked.
 * Fenced code blocks and existing links are never changed.
 */

const GITHUB_URL_REPO_RE = /github\.com\/([A-Za-z0-9][\w-]*)\/([\w.-]+?)(?:\.git)?(?=[/#?\s)`'">\]]|$)/g;
const QUALIFIED_REF_RE = /\b([A-Za-z0-9][\w-]*)\/([\w.-]+)#(\d{1,7})\b/g;
const INLINE_REPO_RE = /^([A-Za-z0-9][\w-]*)\/([A-Za-z0-9][\w.-]*)$/;
const NOT_OWNERS = new Set([
  'src', 'test', 'tests', 'lib', 'docs', 'app', 'apps', 'packages', 'scripts', 'node_modules',
  'build', 'dist', 'out', 'bin', 'tmp', 'origin', 'refs', 'heads', 'remotes', 'usr', 'etc',
  'home', 'var', 'opt', 'resources', 'public', 'static', 'assets', 'config', 'main', 'master',
]);
// A span we must not touch: inline code, a markdown link/image, an autolink, or a bare URL.
const SPAN_RE = /(`+)([^`]*?)\1|!?\[[^\]]*\]\([^)]*\)|<https?:\/\/[^>]+>|https?:\/\/[^\s)<>\]]+/g;

export interface GithubRepoRef { owner: string; repo: string }

function repoKey(owner: string, repo: string): string {
  return `${owner}/${repo.replace(/\.git$/, '')}`;
}

/** Repositories named in the message, in first-seen order. */
export function findGithubRepos(markdown: string): GithubRepoRef[] {
  const seen = new Map<string, GithubRepoRef>();
  const add = (owner: string, repo: string) => {
    const clean = repo.replace(/\.git$/, '').replace(/[.]+$/, '');
    if (!clean || NOT_OWNERS.has(owner.toLowerCase())) return;
    const key = repoKey(owner, clean).toLowerCase();
    if (!seen.has(key)) seen.set(key, { owner, repo: clean });
  };
  for (const m of markdown.matchAll(GITHUB_URL_REPO_RE)) add(m[1], m[2]);
  for (const m of markdown.matchAll(QUALIFIED_REF_RE)) add(m[1], m[2]);
  for (const m of markdown.matchAll(/`([^`\n]+)`/g)) {
    const inline = INLINE_REPO_RE.exec(m[1].trim());
    // `owner/repo` with a file extension is a path, not a repository.
    if (inline && !/\.(?:[a-z]{1,5})$/i.test(inline[2])) add(inline[1], inline[2]);
  }
  return [...seen.values()];
}

export function githubIssueUrl(repo: GithubRepoRef, num: string): string {
  // /issues/N redirects to /pull/N when N is a pull request.
  return `https://github.com/${repo.owner}/${repo.repo}/issues/${num}`;
}

export function githubCommitUrl(repo: GithubRepoRef, sha: string): string {
  return `https://github.com/${repo.owner}/${repo.repo}/commit/${sha}`;
}

function isCommitSha(text: string): boolean {
  return /^[0-9a-f]{7,40}$/.test(text) && /[a-f]/.test(text) && /\d/.test(text);
}

function linkInlineCode(code: string, raw: string, repo?: GithubRepoRef): string {
  const text = code.trim();
  const qualified = /^([A-Za-z0-9][\w-]*)\/([\w.-]+)#(\d{1,7})$/.exec(text);
  if (qualified) return `[${raw}](${githubIssueUrl({ owner: qualified[1], repo: qualified[2] }, qualified[3])})`;
  if (!repo) return raw;
  const bare = /^#(\d{1,7})$/.exec(text);
  if (bare) return `[${raw}](${githubIssueUrl(repo, bare[1])})`;
  if (isCommitSha(text)) return `[${raw}](${githubCommitUrl(repo, text)})`;
  return raw;
}

function linkPlainText(text: string, repo?: GithubRepoRef): string {
  let out = text.replace(QUALIFIED_REF_RE, (whole, owner: string, name: string, num: string, offset: number) => {
    const prev = offset > 0 ? text[offset - 1] : '';
    if (prev === '/' || prev === '[') return whole;
    return `[${whole}](${githubIssueUrl({ owner, repo: name }, num)})`;
  });
  if (repo) {
    // Bare #N after start, whitespace or an opening bracket. Skip refs already
    // inside a link we just made.
    out = out.replace(/(^|[\s(])#(\d{2,7})\b(?![\]\w])/g, (whole, lead: string, num: string) =>
      `${lead}[#${num}](${githubIssueUrl(repo, num)})`);
  }
  return out;
}

function linkLine(line: string, repo?: GithubRepoRef): string {
  let out = '';
  let last = 0;
  for (const m of line.matchAll(SPAN_RE)) {
    const start = m.index ?? 0;
    out += linkPlainText(line.slice(last, start), repo);
    out += m[1] !== undefined ? linkInlineCode(m[2], m[0], repo) : m[0];
    last = start + m[0].length;
  }
  return out + linkPlainText(line.slice(last), repo);
}

export function linkifyGithubRefs(markdown: string, fallbackRepo?: GithubRepoRef): string {
  if (!markdown || !/#\d|[0-9a-f]{7}/.test(markdown)) return markdown;
  const repos = findGithubRepos(markdown);
  const repo = repos.length === 1 ? repos[0] : repos.length === 0 ? fallbackRepo : undefined;

  let fence: string | null = null;
  return markdown.split('\n').map((line) => {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
      return line;
    }
    if (fence || /^( {4}|\t)/.test(line)) return line;
    return linkLine(line, repo);
  }).join('\n');
}

/** Short label for a GitHub URL used as its own link text, e.g. `owner/repo#12`. */
export function shortGithubLabel(href: string): string | undefined {
  const m = /^https?:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/(pull|issues|commit|tree)\/([^\s?#]+)\/?(?:[?#].*)?$/.exec(href);
  if (!m) return undefined;
  const [, owner, repo, kind, rest] = m;
  if ((kind === 'pull' || kind === 'issues') && /^\d+$/.test(rest)) return `${owner}/${repo}#${rest}`;
  if (kind === 'commit') return `${owner}/${repo}@${rest.slice(0, 10)}`;
  if (kind === 'tree') return `${owner}/${repo}:${decodeURIComponent(rest)}`;
  return undefined;
}
