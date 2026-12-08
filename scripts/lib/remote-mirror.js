'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { GitHub } = require('./github');

const workflow = 'triality-mods-mirror.yml';
const dispatchRoute = (repo) => `/repos/${repo}/actions/workflows/${workflow}`;

async function installRemoteMirror(gh, repo, branch) {
  const root = path.join(__dirname, '../..');
  const files = ['scripts/lib/remote-mirror.js', 'scripts/lib/github.js', 'scripts/lib/upload-pool.js', 'scripts/models3d-mirror.js']
    .map((file) => ({ path: file, content: fs.readFileSync(path.join(root, file)) }));
  files.push({ path: `.github/workflows/${workflow}`, content: fs.readFileSync(path.join(root, 'scripts', workflow)) });
  return gh.commitFiles(repo, branch, files, [], 'Настройка серверной копии файлов модов');
}

async function remoteMirrorEnabled(gh, repo) {
  return (await gh.tryApi('GET', dispatchRoute(repo)))?.state === 'active';
}

async function copyOnGitHub({ gh, repo, branch, assetBase, parts, log, wait = sleep }) {
  const content = Buffer.from(JSON.stringify({ assetBase, parts })).toString('base64');
  const manifest = await gh.api('POST', `/repos/${repo}/git/blobs`, { content, encoding: 'base64' });
  const run = await gh.api('POST', `${dispatchRoute(repo)}/dispatches`, {
    ref: branch,
    inputs: { manifest: manifest.sha },
  }, { 'X-GitHub-Api-Version': '2026-03-10' });
  if (!Number.isSafeInteger(run?.workflow_run_id)) throw new Error('GitHub не вернул номер серверного копирования');
  const runPath = `/repos/${repo}/actions/runs/${run.workflow_run_id}`;
  const url = `https://github.com/${repo}/actions/runs/${run.workflow_run_id}`;
  log(`   GitHub копирует файлы из R2 на сервере: ${url}`);
  const deadline = Date.now() + 60 * 60 * 1000;
  while (Date.now() < deadline) {
    // Новый запуск не сразу появляется в API после dispatch.
    const state = await gh.tryApi('GET', runPath);
    if (state?.status === 'completed') {
      if (state.conclusion === 'success') return;
      throw new Error(`Серверная копия GitHub завершилась с ошибкой (${state.conclusion}): ${url}`);
    }
    await wait(10000);
  }
  throw new Error(`Истекло время ожидания серверной копии GitHub: ${url}`);
}

module.exports = { installRemoteMirror, remoteMirrorEnabled, copyOnGitHub };

if (require.main === module) {
  (async () => {
    const repo = process.env.GITHUB_REPOSITORY;
    const { inputs } = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    if (!/^[a-f0-9]{40}$/.test(inputs?.manifest)) throw new Error('Неверный идентификатор списка файлов');
    const gh = new GitHub(process.env.GITHUB_TOKEN);
    const blob = await gh.api('GET', `/repos/${repo}/git/blobs/${inputs.manifest}`);
    const { assetBase, parts } = JSON.parse(Buffer.from(blob.content, 'base64'));
    if (new URL(assetBase).protocol !== 'https:') throw new Error('Для серверной копии требуется HTTPS-адрес R2');
    const catalog = { assetBase, mods: [{ variants: [{ files: [{ parts }] }] }] };
    await require('../models3d-mirror').mirrorModFiles({ gh, repo, catalog });
  })().catch((e) => { console.error(e.message); process.exitCode = 1; });
}
