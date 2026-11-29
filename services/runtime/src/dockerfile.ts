/** A Dockerfile for projects that don't ship one, or undefined when the stack isn't recognised. */
export function defaultDockerfile(
  files: string[],
  packageJson?: { scripts?: Record<string, string> },
): { dockerfile: string; port: number } | undefined {
  const has = (f: string) => files.includes(f);
  const scripts = packageJson?.scripts ?? {};

  if (has('package.json') && scripts.start) {
    return {
      port: 3000,
      dockerfile: [
        'FROM node:22-slim',
        'WORKDIR /app',
        'COPY . .',
        'RUN npm ci || npm install',
        'RUN npm run build --if-present',
        'ENV HOST=0.0.0.0 PORT=3000',
        'EXPOSE 3000',
        'CMD ["npm","start"]',
      ].join('\n'),
    };
  }

  if (has('package.json') && scripts.build) {
    return {
      port: 80,
      dockerfile: [
        'FROM node:22-slim AS build',
        'WORKDIR /app',
        'COPY . .',
        'RUN npm ci || npm install',
        'RUN npm run build',
        'RUN mkdir /out && cp -r "$(test -d dist && echo dist || echo build)"/. /out/',
        'FROM nginx:alpine',
        // SPA routes fall back to index.html.
        `RUN printf 'server { listen 80; root /usr/share/nginx/html; location / { try_files $uri $uri/ /index.html; } }' > /etc/nginx/conf.d/default.conf`,
        'COPY --from=build /out /usr/share/nginx/html',
        'EXPOSE 80',
      ].join('\n'),
    };
  }

  const entry = ['main.py', 'app.py'].find(has);

  if (has('requirements.txt') && entry) {
    return {
      port: 8000,
      dockerfile: [
        'FROM python:3.12-slim',
        'WORKDIR /app',
        'COPY requirements.txt .',
        'RUN pip install --no-cache-dir -r requirements.txt',
        'COPY . .',
        'ENV PORT=8000 HOST=0.0.0.0 PYTHONUNBUFFERED=1',
        'EXPOSE 8000',
        `CMD ["python","${entry}"]`,
      ].join('\n'),
    };
  }

  if (has('index.html')) {
    return { port: 80, dockerfile: 'FROM nginx:alpine\nCOPY . /usr/share/nginx/html\nEXPOSE 80' };
  }

  return undefined;
}
