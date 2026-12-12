/**
 * Cross-harness skill catalog.
 *
 * Each harness only discovers skills in its own folders: Claude Code reads
 * `.claude/skills`, Codex reads `.agents/skills` and `~/.codex/skills`, and
 * Antigravity/Cursor/OpenCode read neither. Build scans all of them (the same
 * scan that feeds the slash menu), so every harness gets a compact index of the
 * skills it would not otherwise see and can open a SKILL.md when a task calls
 * for it. Typed `/name` invocations are inlined separately by
 * slash-workflow.service, so they work in every harness either way.
 */

export interface CatalogSkill {
  name: string;
  /** Skill directory (or SKILL.md path) as reported by the scanner. */
  path: string;
  description?: string;
  scope: 'user' | 'project';
}

/** Skill folders each harness already loads on its own. */
const NATIVE_SKILL_DIRS: Record<string, RegExp[]> = {
  claude: [/\/\.claude\/skills\//],
  codex: [/\/\.agents\/skills\//, /\/\.codex\/skills\//],
};

const DEFAULT_MAX_CHARS = 10_000;
const DEFAULT_MAX_NAME_CHARS = 12_000;
const DESCRIPTION_MAX_CHARS = 110;

function skillFilePath(skillPath: string): string {
  return skillPath.endsWith('/SKILL.md') ? skillPath : `${skillPath.replace(/\/+$/, '')}/SKILL.md`;
}

export function isNativeSkill(skill: CatalogSkill, harness: string): boolean {
  const file = skillFilePath(skill.path);
  return (NATIVE_SKILL_DIRS[harness] || []).some((pattern) => pattern.test(file));
}

function oneLine(text: string | undefined): string {
  const flat = (text || '').replace(/\s+/g, ' ').trim();
  return flat.length > DESCRIPTION_MAX_CHARS ? `${flat.slice(0, DESCRIPTION_MAX_CHARS - 1).trimEnd()}…` : flat;
}

/**
 * Format the skills `harness` cannot discover natively. Skills whose name the
 * harness already has natively are left out (its own copy wins). Project skills
 * come first; once the budget for described entries runs out, the rest are
 * listed by name with their folder so nothing is silently dropped.
 */
export function formatSkillCatalog(
  skills: CatalogSkill[],
  harness: string,
  options: { maxChars?: number; maxNameChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const maxNameChars = options.maxNameChars ?? DEFAULT_MAX_NAME_CHARS;
  const nativeNames = new Set(skills.filter((skill) => isNativeSkill(skill, harness)).map((skill) => skill.name));
  const seen = new Set<string>();
  const foreign = skills
    .filter((skill) => !isNativeSkill(skill, harness) && !nativeNames.has(skill.name))
    .filter((skill) => (seen.has(skill.name) ? false : (seen.add(skill.name), true)));
  if (foreign.length === 0) return '';

  // Project skills first, then smaller folders before big ones, so a folder of
  // hundreds of skills can't crowd out the handful installed for another harness.
  const folderOf = (skill: CatalogSkill) => skillFilePath(skill.path).replace(/\/[^/]+\/SKILL\.md$/, '');
  const folderSize = new Map<string, number>();
  for (const skill of foreign) folderSize.set(folderOf(skill), (folderSize.get(folderOf(skill)) || 0) + 1);
  foreign.sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
    const bySize = (folderSize.get(folderOf(a)) || 0) - (folderSize.get(folderOf(b)) || 0);
    return bySize || folderOf(a).localeCompare(folderOf(b)) || a.name.localeCompare(b.name);
  });

  const described: string[] = [];
  const rest: CatalogSkill[] = [];
  let used = 0;
  for (const skill of foreign) {
    const line = `- ${skill.name}: ${oneLine(skill.description) || '(no description)'} — ${skillFilePath(skill.path)}`;
    if (rest.length === 0 && used + line.length + 1 <= maxChars) {
      described.push(line);
      used += line.length + 1;
    } else {
      rest.push(skill);
    }
  }

  // Everything else by name, grouped by folder; a folder that no longer fits
  // is still named with its count so the model knows to list it.
  const overflow = (() => {
    if (rest.length === 0) return '';
    const byDir = new Map<string, string[]>();
    for (const skill of rest) byDir.set(folderOf(skill), [...(byDir.get(folderOf(skill)) || []), skill.name]);
    const lines: string[] = [];
    const unlisted: string[] = [];
    let size = 0;
    for (const [dir, names] of byDir) {
      const kept: string[] = [];
      let lineSize = dir.length + 2;
      for (const name of names) {
        if (size + lineSize + name.length + 2 > maxNameChars) break;
        kept.push(name);
        lineSize += name.length + 2;
      }
      if (kept.length) {
        lines.push(`${dir}: ${kept.join(', ')}`);
        size += lineSize;
      }
      if (kept.length < names.length) unlisted.push(`${dir} (${names.length - kept.length} more)`);
    }
    const tail = unlisted.length ? `\nNot listed, list the folder to see them: ${unlisted.join('; ')}` : '';
    return `\nMore skills (open <folder>/<name>/SKILL.md):\n${lines.join('\n')}${tail}`;
  })();

  return `<skill_catalog>
Skills installed for other coding harnesses on this machine. They work here too:
when a task matches one, or the user names it (e.g. "/name"), read its SKILL.md
with your file tools and follow it. Paths inside a skill are relative to its folder.
${described.join('\n')}${overflow}
</skill_catalog>`;
}
