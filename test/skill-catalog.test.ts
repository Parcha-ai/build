import assert from 'node:assert';
import { formatSkillCatalog, isNativeSkill, type CatalogSkill } from '../src/main/services/skill-catalog';

const H = '/home/ubuntu';
const skills: CatalogSkill[] = [
  { name: 'gstack', path: `${H}/.claude/skills/gstack`, description: 'Browser QA', scope: 'user' },
  { name: 'autoship', path: `${H}/.codex/skills/autoship`, description: 'Run /ship with approval granted', scope: 'user' },
  { name: 'plan', path: `${H}/.agents/skills/plan`, description: 'Plan work', scope: 'user' },
  { name: 'gstack', path: `${H}/.agents/skills/gstack`, description: 'dup of claude gstack', scope: 'user' },
  { name: 'deploy', path: '/repo/.claude/skills/deploy', description: 'Deploy the repo', scope: 'project' },
];

// Native folders per harness.
assert.ok(isNativeSkill(skills[0], 'claude') && !isNativeSkill(skills[0], 'codex'));
assert.ok(isNativeSkill(skills[1], 'codex') && !isNativeSkill(skills[1], 'claude'));
assert.ok(!isNativeSkill(skills[1], 'antigravity'));

// Claude sees only the Codex/Agent Skills ones it can't load itself; the
// .agents copy of gstack is dropped because Claude already has gstack.
const claude = formatSkillCatalog(skills, 'claude');
assert.ok(claude.includes('autoship') && claude.includes(`${H}/.codex/skills/autoship/SKILL.md`));
assert.ok(claude.includes('- plan:'));
assert.ok(!claude.includes('gstack') && !claude.includes('deploy'));

// Codex sees the Claude-only ones, project first; gstack is left out because
// Codex already loads its own .agents/skills copy.
const codex = formatSkillCatalog([...skills, { name: 'qa', path: `${H}/.claude/skills/qa`, description: 'QA', scope: 'user' }], 'codex');
assert.ok(codex.includes('- deploy:') && codex.includes('- qa:'));
assert.ok(!codex.includes('autoship') && !codex.includes('gstack') && !codex.includes('- plan:'));
assert.ok(codex.indexOf('- deploy:') < codex.indexOf('- qa:'));

// Antigravity sees everything, each name once.
const agy = formatSkillCatalog(skills, 'antigravity');
for (const name of ['gstack', 'autoship', 'plan', 'deploy']) assert.ok(agy.includes(`- ${name}:`), name);
assert.strictEqual(agy.match(/- gstack:/g)?.length, 1);

// Nothing foreign → no block.
assert.strictEqual(formatSkillCatalog(skills.slice(0, 1), 'claude'), '');

// Budget: overflow skills are still named, and the block stays bounded.
const many: CatalogSkill[] = Array.from({ length: 600 }, (_, i) => ({
  name: `skill-${String(i).padStart(3, '0')}`, path: `${H}/.claude/skills/skill-${i}`, description: 'x'.repeat(200), scope: 'user',
}));
const few: CatalogSkill[] = [{ name: 'autoship', path: `${H}/.codex/skills/autoship`, description: 'ship', scope: 'user' }];
const big = formatSkillCatalog([...many, ...few], 'antigravity', { maxChars: 4000, maxNameChars: 3000 });
assert.ok(big.length < 7800, String(big.length));
// The small Codex folder is described even though the Claude folder is huge.
assert.ok(big.includes(`- autoship: ship — ${H}/.codex/skills/autoship/SKILL.md`));
assert.ok(big.includes('More skills') && big.includes(`${H}/.claude/skills (`) && big.includes('more)'));
console.log('skill catalog: ok');
