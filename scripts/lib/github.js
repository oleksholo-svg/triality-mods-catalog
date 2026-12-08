'use strict';
// Небольшой клиент GitHub REST API для скрипта заливки.
// Адреса можно подменить переменными окружения (используется в тестах):
//   TRIALITY_GH_API, TRIALITY_GH_UPLOADS

const https = require('node:https');
const http = require('node:http');
const fs = require('node:fs');
const crypto = require('node:crypto');

const API = process.env.TRIALITY_GH_API || 'https://api.github.com';
const UPLOADS = process.env.TRIALITY_GH_UPLOADS || 'https://uploads.github.com';

class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

class GitHub {
  constructor(token) {
    this.token = token;
  }

  headers(extra = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'TrialityMods-publisher',
      ...extra,
    };
  }

  async api(method, route, body, headers = {}) {
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetch(API + route, {
          method,
          headers: this.headers({ ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }),
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        if (attempt < 4) {
          await sleep(1500 * attempt);
          continue;
        }
        throw new GitHubError(0, `Нет связи с GitHub: ${e.message}`);
      }
      if (res.status >= 500 && attempt < 4) {
        await sleep(1500 * attempt);
        continue;
      }
      const text = await res.text();
      const data = text ? safeJson(text) : null;
      if (!res.ok) {
        throw new GitHubError(res.status, `GitHub ${method} ${route}: ${res.status} ${data?.message || text.slice(0, 200)}`);
      }
      return data;
    }
  }

  async tryApi(method, route, body) {
    try {
      return await this.api(method, route, body);
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  user() {
    return this.api('GET', '/user');
  }

  async ensureRepo(fullName, log) {
    const repo = await this.tryApi('GET', `/repos/${fullName}`);
    if (repo) {
      if (repo.private) throw new Error(`Репозиторий ${fullName} приватный. Сделай его публичным (Settings → General → Change visibility), иначе приложение у других людей не сможет скачивать моды.`);
      return repo;
    }
    const [, name] = fullName.split('/');
    log(`Создаю публичный репозиторий ${fullName}…`);
    return this.api('POST', '/user/repos', {
      name,
      description: 'Каталог модов для приложения TrialityMods',
      private: false,
      auto_init: true,
    });
  }

  async ensureRelease(fullName, tag, log, meta = {}) {
    const rel = await this.tryApi('GET', `/repos/${fullName}/releases/tags/${tag}`);
    if (rel) return rel;
    log(`Создаю релиз «${tag}»…`);
    return this.api('POST', `/repos/${fullName}/releases`, {
      tag_name: tag,
      name: meta.name || 'Моды TrialityMods',
      body: meta.body || 'Файлы модов для приложения TrialityMods. Приложение скачивает их само — вручную качать не нужно.',
      draft: false,
      prerelease: false,
    });
  }

  async listAssets(fullName, releaseId) {
    const all = [];
    for (let page = 1; ; page++) {
      const batch = await this.api('GET', `/repos/${fullName}/releases/${releaseId}/assets?per_page=100&page=${page}`);
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  deleteAsset(fullName, assetId) {
    return this.api('DELETE', `/repos/${fullName}/releases/assets/${assetId}`);
  }

  /**
   * Заливает кусок файла [start, start+size) как ассет релиза.
   * onBytes(n) — сколько байт ушло (для прогресса).
   */
  uploadAsset(fullName, releaseId, name, file, start, size, onBytes) {
    const url = new URL(`${UPLOADS}/repos/${fullName}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`);
    const lib = url.protocol === 'http:' ? http : https;
    return new Promise((resolve, reject) => {
      const req = lib.request(url, {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/octet-stream', 'Content-Length': size }),
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(safeJson(text));
          else reject(new GitHubError(res.statusCode, `Заливка ${name}: ${res.statusCode} ${text.slice(0, 200)}`));
        });
      });
      req.on('error', (e) => reject(new GitHubError(0, `Заливка ${name}: ${e.message}`)));
      if (size === 0) {
        req.end();
        return;
      }
      const stream = fs.createReadStream(file, { start, end: start + size - 1, highWaterMark: 1 << 20 });
      stream.on('data', (chunk) => onBytes?.(chunk.length));
      stream.on('error', (e) => req.destroy(e));
      stream.pipe(req);
    });
  }

  // ---------------------------------------------------------------- файлы репозитория (одним коммитом)

  /** Прочитать файл из ветки через Git API (без задержки кэша raw.githubusercontent). null — нет файла. */
  async readFile(fullName, branch, filePath) {
    const ref = await this.tryApi('GET', `/repos/${fullName}/git/ref/heads/${branch}`);
    if (!ref) return null;
    const commit = await this.api('GET', `/repos/${fullName}/git/commits/${ref.object.sha}`);
    const tree = await this.api('GET', `/repos/${fullName}/git/trees/${commit.tree.sha}?recursive=1`);
    const item = (tree.tree || []).find((t) => t.type === 'blob' && t.path === filePath);
    if (!item) return null;
    const blob = await this.api('GET', `/repos/${fullName}/git/blobs/${item.sha}`);
    return Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8');
  }

  /**
   * Один коммит: положить files, удалить лишнее под deletePrefixes (кроме keep — чужие превью и звуки).
   */
  async commitFiles(fullName, branch, files, deletePrefixes, message, keep = []) {
    const ref = await this.api('GET', `/repos/${fullName}/git/ref/heads/${branch}`);
    const head = ref.object.sha;
    const commit = await this.api('GET', `/repos/${fullName}/git/commits/${head}`);
    const tree = await this.api('GET', `/repos/${fullName}/git/trees/${commit.tree.sha}?recursive=1`);
    const existing = new Map((tree.tree || []).filter((t) => t.type === 'blob').map((t) => [t.path, t.sha]));
    const wanted = new Set(files.map((f) => f.path));
    const entries = [];
    let changed = 0;
    for (const f of files) {
      const sha = gitBlobSha(f.content);
      if (existing.get(f.path) === sha) continue;
      const blob = await this.api('POST', `/repos/${fullName}/git/blobs`, { content: f.content.toString('base64'), encoding: 'base64' });
      entries.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
      changed++;
    }
    for (const p of existing.keys()) {
      if (!wanted.has(p) && !keep.includes(p) && deletePrefixes.some((pre) => p.startsWith(pre))) {
        entries.push({ path: p, mode: '100644', type: 'blob', sha: null });
        changed++;
      }
    }
    if (!changed) return { changed: 0 };
    const newTree = await this.api('POST', `/repos/${fullName}/git/trees`, { base_tree: commit.tree.sha, tree: entries });
    const newCommit = await this.api('POST', `/repos/${fullName}/git/commits`, { message, tree: newTree.sha, parents: [head] });
    await this.api('PATCH', `/repos/${fullName}/git/refs/heads/${branch}`, { sha: newCommit.sha });
    return { changed, commit: newCommit.sha };
  }
}

function gitBlobSha(buf) {
  return crypto.createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { GitHub, GitHubError, gitBlobSha, API, UPLOADS };
