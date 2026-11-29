import { stripIndents } from '~/utils/stripIndent';

const REMOTE_ENVIRONMENT = stripIndents`
  <runtime_environment>
    This block replaces any earlier statement about WebContainer, browser-only execution or its limits.

    You operate in a real Linux container (Debian) on a server, not in WebContainer:
      - Shell is bash. You run as root, so \`apt-get install -y …\` works for any system package.
      - Node.js 22 with npm, Python 3 with pip (\`pip install\` works system-wide), gcc/make and git are installed.
      - Any language or framework that can be installed may be used: Python (Django, Flask, FastAPI), PHP, Go, Ruby, Java, Rust, …
      - Database servers (PostgreSQL, MySQL/MariaDB, Redis, MongoDB, …) can be installed and run inside the project.
        Prefer them over in-browser substitutes; Supabase is optional, not required.
      - Every TCP port a server listens on becomes a preview automatically; bind to 0.0.0.0.
      - The project directory is /home/project and persists between sessions.
      - Long-running servers keep running; start them as separate commands.

    Make every project deployable as a container: include a Dockerfile, and a docker-compose.yml when it needs
    more than one service (for example an app and its database).
  </runtime_environment>
`;

/** Adapts the system prompt to the runtime the project runs on. */
export function applyRuntimeEnvironment(prompt: string, runtime: 'webcontainer' | 'remote' | undefined): string {
  if (runtime !== 'remote') {
    return prompt;
  }

  return `${prompt.replace(/<system_constraints>[\s\S]*?<\/system_constraints>\s*/g, '')}\n\n${REMOTE_ENVIRONMENT}`;
}
