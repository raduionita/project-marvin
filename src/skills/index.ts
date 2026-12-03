import { basename, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readdirSync, readFileSync } from 'fs';

import type Engine from '../engine.js';
import { Skill } from '../types.js';

let skills: string[] = [];

// default skill files shipped with marvin (src/skills/*.md), returned as
// full file names (parseSkill expects the path, .md included)
function listInternalSkills(engine: Engine): string[] {
  const spath = join(dirname(fileURLToPath(import.meta.url)));
  return readdirSync(spath).filter(f =>
    f !== 'index.ts' &&
    !f.includes('.test.ts') &&
    !f.includes('.d.ts') &&
    (engine.isTest || !f.includes('.mock.ts')) &&
    f.endsWith('.md')
  ).map(f => f.replace('.md', ''));
}

// custom skill files in the user workspace (~/.marvin/skills/*.md)
function listCustomSkills(engine: Engine): string[] {
  const wpath = join(engine.work, 'skills');
  if (!existsSync(wpath)) return [];
  return readdirSync(wpath).filter(f =>
    f !== 'index.ts' &&
    !f.includes('.test.ts') &&
    !f.includes('.d.ts') &&
    (engine.isTest || !f.includes('.mock.ts')) &&
    f.endsWith('.md')
  ).map(f => f.replace('.md', ''));
}

// listSkills combines internal and custom skills
export function listSkills(engine: Engine): string[] {
  if (!skills.length) skills;
  return skills = [...new Set([...listInternalSkills(engine), ...listCustomSkills(engine)])];
}

// find a skill file by id, matching the id case-insensitively: the shipped
// skills use uppercase names (TOOLS-CREATE.md) while commands accept lowercase
function findSkillFile(dir: string, id: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  const exact = join(dir, `${id}.md`);
  if (existsSync(exact)) return exact;
  const target = `${id}.md`.toLowerCase();
  const match = readdirSync(dir).find(f => f.toLowerCase() === target);
  return match ? join(dir, match) : undefined;
}

/**
 * loadSkill loads a Skill by id (custom workspace skills override defaults)
 * @throws Error if the skill is not found
 */
export function loadSkill(engine: Engine, id: string): Skill {
  // custom workspace skills override internal ones with the same id
  const cpath = findSkillFile(join(engine.work, 'skills'), id);
  if (cpath)
    return { ...parseSkill(cpath, 'custom'), id };
  const ipath = findSkillFile(dirname(fileURLToPath(import.meta.url)), id);
  if (ipath)
    return { ...parseSkill(ipath, 'default'), id };
  // else throw
  throw new Error(`skill "${id}" not found`);
}

// parse the .md header into skill meta data: id = file name (uppercased),
// title = first # heading, description = first paragraph after the heading
export function parseSkill(file: string, source: 'default' | 'custom'): Skill {
  const id = basename(file, '.md');
  const content = readFileSync(file, 'utf8');

  let title = id;
  let description = '';

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;

    // first heading becomes the title
    if (line.startsWith('# ')) {
      title = line.slice(2).trim() || id;
      // description = first paragraph after the title
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!.trim();
        if (!next) continue;
        if (next.startsWith('#')) break;
        description = next.slice(0, 200);
        break;
      }
      break;
    }

    // no heading: the first paragraph is the description
    if (line.startsWith('-') || line.startsWith('*')) continue;
    description = line.slice(0, 200);
    break;
  }

  return { id, title, description, file, source };
}

// load the .md content of a skill dynamically (skills are never kept in memory)
export function readSkill(skill: Skill): string {
  return readFileSync(skill.file, 'utf8');
}
