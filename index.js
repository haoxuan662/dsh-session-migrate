/**
 * DSH plugin bundle that provides the `dsh-session-migrate` skill.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const PROVIDER_NAME = 'dsh-session-migrate';
const SKILL_BODY_URL = new URL('./SKILL.md', import.meta.url);
const RESOURCE_BASE = {
  kind: 'directory',
  path: fileURLToPath(new URL('./', import.meta.url)),
};
const INVOCATION = { modelInvocable: true, userInvocable: true };
const DESCRIPTION = 'Migrate or move a DeepSeek Harness (DSH) session and its subagent logs from one workspace to another when DSH has no built-in cross-workspace move. Use for requests such as “把某个会话移到另一个工作区” or “迁移 DSH 会话”.';
const CANDIDATE = {
  name: PROVIDER_NAME,
  description: DESCRIPTION,
  invocation: INVOCATION,
  provider: PROVIDER_NAME,
  source: 'custom',
  resourceBase: RESOURCE_BASE,
  // Same precedence as bundled skills; a user-installed skill can override it.
  rank: 600,
  locator: SKILL_BODY_URL,
};

function stripFrontmatter(markdown) {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
}

const provider = {
  name: PROVIDER_NAME,
  list: () => Promise.resolve([CANDIDATE]),
  async get() {
    const markdown = await readFile(SKILL_BODY_URL, 'utf8');
    return {
      name: CANDIDATE.name,
      description: CANDIDATE.description,
      invocation: CANDIDATE.invocation,
      provider: CANDIDATE.provider,
      source: CANDIDATE.source,
      resourceBase: RESOURCE_BASE,
      content: stripFrontmatter(markdown),
    };
  },
};

export const name = PROVIDER_NAME;
export const inject = ['skills'];

export function apply(ctx) {
  ctx.skills.registerProvider(() => provider);
}
