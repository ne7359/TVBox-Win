const test = require('node:test');
const assert = require('node:assert/strict');

test('分开显示季集、清晰度、编码与大小，不改变原始名称', async () => {
  const { episodeLabel } = await import('../renderer/js/episode-label.js');
  const raw = '[1.6GB]Example.World.2021.S01E290.2160p.WEB-DL.H.265.DDP2.0.mp4【作品】';
  const label = episodeLabel(raw);
  assert.equal(label.title, '第 1 季 · 第 290 集');
  assert.equal(label.meta, '4K · HEVC · 1.6 GB');
  assert.equal(label.original, raw);
  assert.equal(episodeLabel('EP03.1080p.x264.mkv').title, '第 3 集');
  assert.equal(episodeLabel('[720MB]作品 第28话 720P.mp4').title, '第 28 话');
  assert.equal(episodeLabel('第2季 第12集.1080p.mkv').title, '第 2 季 · 第 12 集');
  for (const name of ['2026.mp4', '1080p.H.265.mkv', '01', '第5集 夏日', 'CCTV-1', '流浪地球2', 'Love2024.mp4']) {
    assert.equal(episodeLabel(name).title, name);
  }
});
