// npx tsx test/github-refs.test.ts
// GitHub refs in agent markdown (#N, owner/repo#N, commit SHAs) render as links.
import assert from 'assert';
import { findGithubRepos, linkifyGithubRefs, shortGithubLabel } from '../src/shared/utils/github-refs';

const ISSUE = 'https://github.com/Parcha-ai/agentrun/issues';
const COMMIT = 'https://github.com/Parcha-ai/agentrun/commit';

// The screenshot case: repo named once in inline code, refs and SHAs as inline code.
const msg = [
  'All 4 PRs in `Parcha-ai/agentrun` stack `#5671` are approved and in the `main` merge queue:',
  '- `#5339` (`c3a2aab9e1`): approved (`6309071836`), queue position 1',
  'Then enqueue stack #5671 onto `main`.',
  '```bash',
  'gh api repos/Parcha-ai/agentrun/pulls/5670 # not #5670',
  '```',
].join('\n');
const out = linkifyGithubRefs(msg);
assert.ok(out.includes(`[\`#5671\`](${ISSUE}/5671)`), out);
assert.ok(out.includes(`[\`#5339\`](${ISSUE}/5339)`), out);
assert.ok(out.includes(`[\`c3a2aab9e1\`](${COMMIT}/c3a2aab9e1)`), out);
assert.ok(out.includes('(`6309071836`)'), 'all-digit ids are not commits');
assert.ok(out.includes(`stack [#5671](${ISSUE}/5671) onto`), out);
assert.ok(out.includes('`main`') && !out.includes('[`main`]'), 'branch names are left alone');
assert.ok(out.includes('gh api repos/Parcha-ai/agentrun/pulls/5670 # not #5670'), 'fenced code untouched');

// Explicit owner/repo#N always links, even with several repos in play.
const multi = linkifyGithubRefs('See acme/web#12 and acme/api#7, also #99.');
assert.ok(multi.includes('[acme/web#12](https://github.com/acme/web/issues/12)'), multi);
assert.ok(multi.includes('[acme/api#7](https://github.com/acme/api/issues/7)'), multi);
assert.ok(multi.endsWith('also #99.'), 'ambiguous repo: bare #N stays plain');

// No repo context: nothing guessed. Paths are not repos.
assert.strictEqual(linkifyGithubRefs('Fixed in #42 via `src/main`.'), 'Fixed in #42 via `src/main`.');
assert.deepStrictEqual(findGithubRepos('`src/foo.ts` and `test/bar`'), []);

// Existing links, URLs and headings stay intact; single-digit refs are not linked.
const kept = 'See [#5](https://x.test/5) and https://github.com/Parcha-ai/agentrun/pull/8#issuecomment-1. Step #2.';
assert.strictEqual(linkifyGithubRefs(kept), kept);

// Raw GitHub URLs get short labels.
assert.strictEqual(shortGithubLabel('https://github.com/Parcha-ai/agentrun/pull/5670'), 'Parcha-ai/agentrun#5670');
assert.strictEqual(shortGithubLabel('https://github.com/a/b/commit/0123456789abcdef'), 'a/b@0123456789');
assert.strictEqual(shortGithubLabel('https://github.com/a/b/tree/aj/fix-x'), 'a/b:aj/fix-x');
assert.strictEqual(shortGithubLabel('https://github.com/a/b'), undefined);

console.log('github-refs: ok');
