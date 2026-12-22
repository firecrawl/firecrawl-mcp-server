import {
  SKILLS_EXTENSION_ID,
  skillEntry,
  SkillsExtension,
  type Skill,
  type SkillReadResult,
} from '@modelcontextprotocol/server/ext/skills';
import type { McpExtension } from './mcp/runtime.js';

/**
 * The Skills extension (`io.modelcontextprotocol/skills`, SEP-2640) for a
 * fixed catalog of Agent Skills, served by the SDK's `SkillsExtension`. Each
 * skill is at `skill://<path>/SKILL.md` with its files as `skill://`
 * resources read through `resources/read`; `skills/list` returns the entries
 * in the order they were given, which the SDK's own catalog would sort. Skill
 * files are not added to `resources/list`.
 */

/** One skill: its folder under `skill://` and its files by path within that folder. */
export type SkillDefinition = {
  path: string;
  files: Record<string, string | Uint8Array>;
};

type SkillCatalog = {
  entries: Skill[];
  files: Map<string, SkillReadResult>;
};

const SKILL_URI = 'skill://';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function fileContent(path: string, content: string | Uint8Array): SkillReadResult {
  const mimeType = path.endsWith('.md') ? 'text/markdown' : undefined;
  let text = typeof content === 'string' ? content : undefined;
  if (text === undefined) {
    try {
      text = utf8.decode(content as Uint8Array);
    } catch {
      return { bytes: content as Uint8Array, mimeType: mimeType ?? 'application/octet-stream' };
    }
  }
  return { text, ...(mimeType ? { mimeType } : {}) };
}

/** Builds every entry (digests, sizes, frontmatter); rejects when a skill breaks the format. */
export async function loadSkillCatalog(skills: SkillDefinition[]): Promise<SkillCatalog> {
  const files = new Map<string, SkillReadResult>();
  const entries = await Promise.all(
    skills.map(async (skill) => {
      const entry = await skillEntry(skill.path, skill.files);
      const listed = new Set(entry.resources === 'dynamic' ? [] : entry.resources.map((file) => file.uri));
      for (const [path, content] of Object.entries(skill.files)) {
        const uri = `${SKILL_URI}${skill.path}/${path}`;
        if (!listed.has(uri)) throw new Error(`Skill ${skill.path}: ${path} is not addressable as ${uri}`);
        if (files.has(uri)) throw new Error(`Skill ${skill.path}: ${uri} is served twice`);
        files.set(uri, fileContent(path, content));
      }
      return entry;
    })
  );
  return { entries, files };
}

export function skillsExtension<Auth>(
  catalog: Promise<SkillCatalog>,
  enabled?: (session: Auth | undefined) => boolean
): McpExtension<Auth> {
  const skills = new SkillsExtension({
    baseUri: SKILL_URI,
    cacheHint: { ttlMs: 300_000, cacheScope: 'private' },
    source: {
      list: async () => ({ skills: (await catalog).entries }),
      get: async (uri) => (await catalog).entries.find((entry) => entry.uri === uri),
      read: async (uri) => (await catalog).files.get(uri),
    },
  });
  return {
    id: SKILLS_EXTENSION_ID,
    ...(enabled ? { enabled } : {}),
    sdk: () => skills,
    sdkResources: SKILL_URI,
  };
}
