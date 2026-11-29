import { describe, expect, it } from 'vitest';
import { defaultDockerfile } from '../src/dockerfile.js';

describe('defaultDockerfile', () => {
  it('serves a build-only (Vite) project with nginx on port 80', () => {
    const result = defaultDockerfile(['package.json', 'index.html', 'src/main.tsx'], {
      scripts: { dev: 'vite', build: 'vite build' },
    });

    expect(result?.port).toBe(80);
    expect(result?.dockerfile).toContain('FROM nginx:alpine');
    expect(result?.dockerfile).toContain('npm run build');
    expect(result?.dockerfile).toContain('try_files');
  });

  it('runs a project with a start script with node on port 3000', () => {
    const result = defaultDockerfile(['package.json', 'server.js'], { scripts: { start: 'node server.js' } });

    expect(result?.port).toBe(3000);
    expect(result?.dockerfile).toContain('FROM node:22-slim');
    expect(result?.dockerfile).toContain('ENV HOST=0.0.0.0 PORT=3000');
    expect(result?.dockerfile).toContain('CMD ["npm","start"]');
  });

  it('runs a Flask-style project with python on port 8000', () => {
    const result = defaultDockerfile(['requirements.txt', 'app.py']);

    expect(result?.port).toBe(8000);
    expect(result?.dockerfile).toContain('FROM python:3.12-slim');
    expect(result?.dockerfile).toContain('CMD ["python","app.py"]');
  });

  it('prefers main.py when both entry points exist', () => {
    expect(defaultDockerfile(['requirements.txt', 'main.py', 'app.py'])?.dockerfile).toContain(
      'CMD ["python","main.py"]',
    );
  });

  it('serves a plain static site with nginx on port 80', () => {
    const result = defaultDockerfile(['index.html', 'style.css']);

    expect(result?.port).toBe(80);
    expect(result?.dockerfile).toContain('COPY . /usr/share/nginx/html');
  });

  it('gives up on an unknown stack', () => {
    expect(defaultDockerfile([])).toBeUndefined();
    expect(defaultDockerfile(['package.json'], { scripts: { dev: 'x' } })).toBeUndefined();
  });
});
