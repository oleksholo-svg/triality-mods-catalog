'use strict';

// Останавливаем новые задачи после ошибки и ждём завершения уже запущенных.
async function uploadPool(items, limit, task) {
  let next = 0;
  let failure = null;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failure && next < items.length) {
      const index = next++;
      try { await task(items[index], index); }
      catch (e) { failure ||= e; }
    }
  }));
  if (failure) throw failure;
}

function uploadMeter(label, size, log) {
  const started = Date.now();
  let last = started;
  let sent = 0;
  log(`${label}: начало, ${(size / 1024 ** 2).toFixed(0)} МБ`);
  return {
    progress(bytes) {
      sent += bytes;
      const now = Date.now();
      if (now - last < 15000) return;
      last = now;
      const seconds = Math.max((now - started) / 1000, 0.001);
      log(`${label}: передано ${Math.min(100, Math.floor(sent / Math.max(size, 1) * 100))}%, ${(sent / 1024 ** 2 / seconds).toFixed(2)} МБ/с, ${Math.round(seconds)} с`);
    },
    done() {
      const seconds = Math.max((Date.now() - started) / 1000, 0.001);
      log(`${label}: готово за ${seconds.toFixed(1)} с, ${(size / 1024 ** 2 / seconds).toFixed(2)} МБ/с`);
    },
  };
}

module.exports = { uploadPool, uploadMeter };
