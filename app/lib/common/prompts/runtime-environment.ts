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

    <running_the_project>
      On this runtime this block overrides any earlier instruction to start servers or dev servers with
      \`project_run_command\`: start them with \`project_run\` (after writing or updating .rakit/run.json), never with
      \`project_run_command\`. Servers started with \`project_run_command\` stop when the user's tab closes or the sandbox idles.
      Describe every runnable part of the project in .rakit/run.json:
      {"version":1,"setup":[{"name","command","cwd?","timeout?"}],"processes":[{"name","command","cwd?","port?","after?":[],"preview?":true,"env?":{},"readyTimeout?"}]}
      - \`timeout\` and \`readyTimeout\` are seconds; at most one process sets \`preview\`, and it needs a \`port\`.
      - Commands stay in the foreground: no \`&\`, no \`service … start\`; start databases with their server binary.
      - Setup steps are idempotent and must rebuild a fresh container: install missing system packages and initialise empty data directories.
      - After creating or changing run.json, call \`project_run\` with \`up\` and poll \`status\` until every process is running.
      - Use \`project_run_command\` only for installs, tests and one-off commands.
      - Code running in the browser cannot reach another service at localhost:<port>; proxy it through the server or the dev server.
      - For .NET set DOTNET_gcServer=0 in \`env\` (1.5 GB RAM).
      - Finish by pointing the user to the Run button, not to manual commands.
    </running_the_project>

    Make every project deployable as one container ("Deploy as container" in bolt):
      - Include a Dockerfile at the project root. The server must listen on 0.0.0.0 and on $PORT when it is set.
      - Persistent files (uploads, SQLite databases) go under $DATA_DIR (a volume at /data when deployed); fall
        back to a local folder such as ./data when DATA_DIR is unset. Everything else in the container is lost
        on every redeploy.
      - A database is provided by bolt at deploy time, never by the project: PostgreSQL, MariaDB/MySQL or SQL
        Server. The app reads DATABASE_URL (postgres://, mysql:// or sqlserver:// form) or DB_HOST, DB_PORT,
        DB_USER, DB_PASSWORD and DB_NAME. Never hard-code credentials and do not add a database service to the
        deploy. During development, install the same engine in this container and point the same variables at it
        (for example in .env); create the schema from the app on startup or with migrations.
      - .env values become environment variables of the deployed container; they are not available at build time.
      - Only signed-in RakIT users can open the deployed app. Every request carries the user in the X-Auth-User,
        X-Auth-Name, X-Auth-Email (may be absent) and X-Auth-Groups headers (\`admin\` = the app's owner, \`user\` =
        everyone else). Values are UTF-8 (Node.js reads headers as latin1). Do not build a login page unless the
        user asks for one. In the preview these headers are not sent, so the app must work without them there.
        Sessions last 12 hours: when a fetch answers 401, reload the page to sign in again.
  </runtime_environment>
`;

/** Adapts the system prompt to the runtime the project runs on. */
export function applyRuntimeEnvironment(prompt: string, runtime: 'webcontainer' | 'remote' | undefined): string {
  if (runtime !== 'remote') {
    return prompt;
  }

  return `${prompt.replace(/<system_constraints>[\s\S]*?<\/system_constraints>\s*/g, '')}\n\n${REMOTE_ENVIRONMENT}`;
}
