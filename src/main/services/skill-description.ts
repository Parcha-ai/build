/**
 * Pull a one-line description out of a SKILL.md: the frontmatter `description:`
 * field when present (the Agent Skills format), otherwise the first heading.
 */
export function skillDescription(content: string): string | undefined {
  const text = content.replace(/^﻿/, '');
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (frontmatter) {
    const lines = frontmatter[1].split(/\r?\n/);
    const index = lines.findIndex((line) => /^description:/.test(line));
    if (index !== -1) {
      let value = lines[index].replace(/^description:\s*/, '').trim();
      if (/^[|>][-+]?$/.test(value)) {
        // Block scalar: the description is the following indented lines.
        const block: string[] = [];
        for (const line of lines.slice(index + 1)) {
          if (line.trim() && !/^\s/.test(line)) break;
          block.push(line.trim());
        }
        value = block.filter(Boolean).join(' ');
      }
      value = value.replace(/^(['"])(.*)\1$/, '$2').trim();
      if (value) return value;
    }
  }
  const body = frontmatter ? text.slice(frontmatter[0].length) : text;
  const heading = body.split('\n').map((line) => line.trim()).find((line) => line.startsWith('#'));
  return heading ? heading.replace(/^#+\s*/, '') : undefined;
}
