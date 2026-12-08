#!/usr/bin/env node
// Запасные копии на GitHub: 3D-модели ганпаков (релиз «models3d») и файлы модов (релиз «mods»).
// Основной адрес — mods.trialityfamq.com (Cloudflare R2), но у части игроков провайдер режет
// Cloudflare, и модель «грузится» бесконечно. Программа тогда берёт файл отсюда.
//
//   node scripts/models3d-mirror.js          залить на GitHub недостающие .glb и файлы модов из каталога
//   node scripts/models3d-mirror.js --dry    только посчитать
// Вызывается и сам — в конце publish-mods и gun3d-foreign.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { GitHub } = require('./lib/github');
const { uploadPool, uploadMeter } = require('./lib/upload-pool');

const TAG = 'models3d';
const say = (s = '') => console.log(s);

/** Залить недостающие модели каталога в релиз models3d. Возвращает число залитых. */
async function mirrorModels({ gh, repo, catalog, dry = false, log = say }) {
  const files = new Map();
  for (const m of catalog.mods) for (const x of m.models3d || []) files.set(x.file, x.size);
  const rel = await gh.ensureRelease(repo, TAG, (s) => log(`   ${s}`), {
    name: '3D-модели ганпаков (запасная копия)',
    body: 'Запасной адрес 3D-моделей для 3D-осмотра в TrialityMods, если основной (Cloudflare) недоступен. Качать вручную не нужно.',
  });
  const have = new Map((await gh.listAssets(repo, rel.id)).map((a) => [a.name, a]));
  const todo = [...files].filter(([name, size]) => !(have.get(name)?.state === 'uploaded' && have.get(name).size === size));
  log(`3D-модели: в каталоге ${files.size}, в запасной копии ${files.size - todo.length}, залить ${todo.length}`);
  if (dry || !todo.length) return 0;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-glb-'));
  let n = 0;
  try {
    for (const [name, size] of todo) {
      const res = await fetch(catalog.assetBase + encodeURIComponent(name));
      if (!res.ok) { log(`   ! ${name}: ${res.status}`); continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      // имя файла начинается с sha256 содержимого — проверяем, что скачалось целиком
      if (buf.length !== size || crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24) !== name.slice(0, 24)) { log(`   ! ${name}: файл не совпал`); continue; }
      const f = path.join(tmp, name);
      fs.writeFileSync(f, buf);
      if (have.has(name)) await gh.deleteAsset(repo, have.get(name).id);
      await gh.uploadAsset(repo, rel.id, name, f, 0, buf.length, () => {});
      fs.rmSync(f);
      n++;
      if (n % 20 === 0) log(`   залито ${n} из ${todo.length}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  log(`3D-модели: залито в запасную копию ${n}`);
  return n;
}

/**
 * Запасная копия файлов модов: релиз «mods» на GitHub. Программа сама берёт файл оттуда, если
 * Cloudflare у игрока не отвечает. local — свои файлы на диске (name → { abs, start, size }):
 * их заливаем сразу; чужие (других авторов) сначала скачиваем из R2.
 * shortcut: всё в один релиз «mods» (лимит GitHub — 1000 файлов, сейчас ~250), подойдёт к лимиту — делить по релизам.
 */
async function mirrorModFiles({ gh, repo, catalog, local = new Map(), dry = false, log = say, copy }) {
  const parts = new Map();
  for (const m of catalog.mods) {
    for (const v of m.variants || []) {
      for (const f of [...(v.files || []), ...(v.options || []).flatMap((o) => o.files || [])]) {
        for (const p of [...(f.parts || []), ...(f.deltas || []).flatMap((d) => d.parts || [])]) if (!p.tag) parts.set(p.name, p);
      }
    }
  }
  const rel = await gh.ensureRelease(repo, 'mods', (s) => log(`   ${s}`));
  const have = new Map((await gh.listAssets(repo, rel.id)).map((a) => [a.name, a]));
  const todo = [...parts.values()].filter((p) => !(have.get(p.name)?.state === 'uploaded' && have.get(p.name).size === p.size));
  const bytes = todo.reduce((s, p) => s + p.size, 0);
  log(`Файлы модов: ${parts.size}, на GitHub ${parts.size - todo.length}, залить ${todo.length} (${(bytes / 1e9).toFixed(2)} ГБ)`);
  if (dry || !todo.length) return 0;
  if (have.size + todo.filter((p) => !have.has(p.name)).length > 1000) throw new Error('в релизе «mods» на GitHub кончается место (1000 файлов) — нужно делить по релизам');
  if (copy) {
    await copy(todo);
    const stored = new Map((await gh.listAssets(repo, rel.id)).filter((a) => a.state === 'uploaded').map((a) => [a.name, a.size]));
    for (const p of todo) if (stored.get(p.name) !== p.size) throw new Error(`${p.name}: копия на GitHub отсутствует или загружена не полностью`);
    return todo.length;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-mirror-'));
  let n = 0;
  try {
    await uploadPool(todo, 2, async (p, index) => {
      let src = local.get(p.name);
      if (!src) {
        // чужой мод: скачать из R2 и проверить
        const f = path.join(tmp, String(index));
        const res = await fetch(catalog.assetBase + encodeURIComponent(p.name));
        if (!res.ok) throw new Error(`${p.name}: R2 ответил ${res.status}. Копия на GitHub не создана.`);
        const hash = crypto.createHash('sha256');
        let size = 0;
        await pipeline(res.body, new Transform({ transform(c, _enc, cb) { hash.update(c); size += c.length; cb(null, c); } }), fs.createWriteStream(f));
        if (size !== p.size || hash.digest('hex') !== p.sha256) throw new Error(`${p.name}: скачалось с ошибкой. Копия на GitHub не создана.`);
        src = { abs: f, start: 0, size: p.size };
      }
      if (have.has(p.name)) await gh.deleteAsset(repo, have.get(p.name).id); // недолитый остаток
      const meter = uploadMeter(`GitHub ${p.name}`, src.size, log);
      await gh.uploadAsset(repo, rel.id, p.name, src.abs, src.start, src.size, (bytes) => meter.progress(bytes));
      meter.done();
      if (src.abs.startsWith(tmp)) fs.rmSync(src.abs, { force: true });
      n++;
      log(`   на GitHub: ${p.name} (${n}/${todo.length})`);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return n;
}

module.exports = { mirrorModels, mirrorModFiles, TAG };

if (require.main === module) {
  (async () => {
    const P = require('./publish-mods');
    const config = { repo: '', branch: 'main', ...P.readJson(P.CONFIG_FILE, {}) };
    const token = P.getToken();
    if (!token) throw new Error('Не найден вход в GitHub: gh auth login');
    const gh = new GitHub(token);
    const catalog = JSON.parse((await gh.readFile(config.repo, config.branch, 'catalog.json')).toString('utf8'));
    const dry = process.argv.includes('--dry');
    await mirrorModels({ gh, repo: config.repo, catalog, dry });
    await mirrorModFiles({ gh, repo: config.repo, catalog, dry });
  })().catch((e) => { console.error(`Ошибка: ${e.message}`); process.exit(1); });
}
