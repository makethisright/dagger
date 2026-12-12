#!/usr/bin/env bun
/**
 * Isolated Lumiverse + Dagger + Mock OpenAI LLM test harness.
 *
 * Usage:
 *   bun run harness
 *   LUMIVERSE_DIR=/path/to/lumiverse PORT=17860 MOCK_LLM_PORT=18080 bun run harness
 *
 * Boots:
 *   1. Deterministic mock OpenAI-compatible server on http://127.0.0.1:${MOCK_LLM_PORT}/v1
 *   2. Dagger build (`dist/backend.js`, `dist/frontend.js`) staged into `{DATA_DIR}/extensions/dagger/repo/`
 *   3. Isolated Lumiverse backend+frontend on http://127.0.0.1:${PORT} with throwaway DATA_DIR
 */

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startMockLlmServer } from './mock-llm-server';

const DAGGER_ROOT = resolve(import.meta.dir, '..');
const LUMIVERSE_DIR = resolve(process.env.LUMIVERSE_DIR || join(DAGGER_ROOT, '..', 'lumiverse'));
const PORT = Number(process.env.PORT || 17860);
const MOCK_LLM_PORT = Number(process.env.MOCK_LLM_PORT || 18080);
const DATA_DIR = resolve(process.env.DATA_DIR || '/tmp/dagger-lumiverse-e2e');
const FRESH = process.argv.includes('--fresh');

async function runOrThrow(cmd: string[], cwd: string) {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'inherit', stderr: 'inherit' });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`Command failed (${code}): ${cmd.join(' ')}`);
  }
}

async function main() {
  if (!existsSync(LUMIVERSE_DIR)) {
    throw new Error(`Lumiverse directory not found at ${LUMIVERSE_DIR}. Set LUMIVERSE_DIR=/path/to/lumiverse`);
  }

  if (FRESH && existsSync(DATA_DIR)) {
    rmSync(DATA_DIR, { recursive: true, force: true });
  }
  mkdirSync(DATA_DIR, { recursive: true });

  // 1-2. Build Dagger and stage it into {DATA_DIR}/extensions/dagger/repo/,
  // if the repo has a build. Without one, Lumiverse boots with no extension.
  const extRepoDir = join(DATA_DIR, 'extensions', 'dagger', 'repo');
  const pkgPath = join(DAGGER_ROOT, 'package.json');
  const hasBuild = existsSync(pkgPath) && Boolean((await Bun.file(pkgPath).json()).scripts?.build);
  if (hasBuild) {
    console.log('[harness] Building Dagger backend & frontend bundles...');
    await runOrThrow(['bun', 'run', 'build'], DAGGER_ROOT);
    rmSync(extRepoDir, { recursive: true, force: true });
    mkdirSync(join(extRepoDir, 'dist'), { recursive: true });
    cpSync(join(DAGGER_ROOT, 'spindle.json'), join(extRepoDir, 'spindle.json'));
    cpSync(join(DAGGER_ROOT, 'dist', 'backend.js'), join(extRepoDir, 'dist', 'backend.js'));
    cpSync(join(DAGGER_ROOT, 'dist', 'frontend.js'), join(extRepoDir, 'dist', 'frontend.js'));
    console.log(`[harness] Staged Dagger extension at ${extRepoDir}`);
  } else {
    console.log('[harness] No Dagger build script found; skipping extension staging.');
  }

  // 3. Ensure Lumiverse backend dependencies are installed
  if (!existsSync(join(LUMIVERSE_DIR, 'node_modules'))) {
    console.log(`[harness] Installing Lumiverse dependencies in ${LUMIVERSE_DIR}...`);
    await runOrThrow(['bun', 'install', '--frozen-lockfile'], LUMIVERSE_DIR);
  }

  // 4. Start deterministic Mock OpenAI LLM server
  const { server: mockServer } = startMockLlmServer(MOCK_LLM_PORT);
  console.log(`[harness] Mock OpenAI LLM listening on http://127.0.0.1:${mockServer.port}/v1`);

  // 5. Start isolated Lumiverse server
  const OWNER_USERNAME = process.env.OWNER_USERNAME || 'admin';
  const OWNER_PASSWORD = process.env.OWNER_PASSWORD || 'dagger-e2e-pass-123';
  const frontendDist = join(LUMIVERSE_DIR, 'frontend', 'dist');
  const lumiProc = Bun.spawn(['bun', 'run', 'src/index.ts'], {
    cwd: LUMIVERSE_DIR,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR,
      OWNER_USERNAME,
      OWNER_PASSWORD,
      ...(existsSync(frontendDist) ? { FRONTEND_DIR: frontendDist } : {}),
    },
    stdout: 'inherit',
    stderr: 'inherit',
  });

  const cleanup = () => {
    try {
      lumiProc.kill();
    } catch {
      // ignore
    }
    try {
      mockServer.stop();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  // Wait for Lumiverse healthcheck
  const baseUrl = `http://127.0.0.1:${PORT}`;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`).catch(() => fetch(baseUrl));
      if (res.ok || res.status < 500) {
        console.log(`\n[harness] READY!`);
        console.log(`  Lumiverse UI:  ${baseUrl}`);
        console.log(`  Mock OpenAI:   http://127.0.0.1:${MOCK_LLM_PORT}/v1`);
        console.log(`  Isolated DATA: ${DATA_DIR}`);
        if (hasBuild) console.log(`  Dagger staged: ${extRepoDir} (import via POST /api/v1/spindle/import-local)`);
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  await lumiProc.exited;
  mockServer.stop();
}

main().catch((err) => {
  console.error('[harness] Fatal error:', err);
  process.exit(1);
});
