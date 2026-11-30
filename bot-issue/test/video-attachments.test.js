import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openIssueStore } from '../lib/store.js';
import { planVideos, savePlannedVideos, sniffVideoMime } from '../lib/host.js';

const MP4_HEADER = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
const MOV_HEADER = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0x00, 0x00, 0x00, 0x00]);
const WEBM_HEADER = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);

test('sniffVideoMime detects mp4, mov, webm and rejects non-video bytes', () => {
  assert.equal(sniffVideoMime(MP4_HEADER), 'video/mp4');
  assert.equal(sniffVideoMime(MOV_HEADER), 'video/quicktime');
  assert.equal(sniffVideoMime(WEBM_HEADER), 'video/webm');
  assert.equal(sniffVideoMime(Buffer.from('not a real video file at all')), null);
});

test('planVideos + savePlannedVideos stores mp4 attachment and emits markdown embed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bot-issue-video-'));
  try {
    const store = openIssueStore({ dbPath: path.join(dir, 'issue.sqlite'), attachmentsDir: path.join(dir, 'att') });
    const issue = store.create({ title: '视频测试' });
    const mp4Path = path.join(dir, 'shot_0.mp4');
    writeFileSync(mp4Path, MP4_HEADER);

    const fakePath = path.join(dir, 'fake.mp4');
    writeFileSync(fakePath, Buffer.from('hello world, not mp4'));
    assert.throws(() => planVideos([fakePath]), /不是支持的视频格式/);

    const planned = planVideos([mp4Path]);
    assert.equal(planned.length, 1);
    assert.equal(planned[0].mime, 'video/mp4');

    const { markdown, attachments } = savePlannedVideos({ store: () => store, issueId: issue.id, planned });
    assert.equal(attachments.length, 1);
    assert.match(markdown, /^!\[shot_0\.mp4\]\(\/api\/bot-issue\?attachment=[0-9a-f]+\)$/);
    const saved = store.getAttachment(attachments[0].id);
    assert.equal(saved.mime, 'video/mp4');
    assert.equal(saved.bytes, MP4_HEADER.length);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('client.js renders video attachments with <video controls> and accepts video uploads', () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(src, /function isVideoMedia/);
  assert.match(src, /h\('video',\s*\{\s*src:\s*href,\s*controls:\s*true/);
  assert.match(src, /accept:\s*'image\/\*,video\/mp4,video\/webm,video\/quicktime'/);
});
