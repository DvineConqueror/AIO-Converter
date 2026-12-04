import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateDownload, publicAddress, downloadName, Downloads } from '../src/core/downloads';
import { Engines } from '../src/core/engines';
import { run } from '../src/core/process';
import { defaults } from '../src/shared/capabilities';

const request = { url: 'https://www.youtube.com/watch?v=abc', kind: 'Video', format: 'mp4', quality: '1080' };
test('download boundary accepts only supported settings and public HTTP links', () => {
  assert.equal(validateDownload(request).format, 'mp4');
  assert.equal(validateDownload({ ...request, kind: 'Audio', format: 'mp3' }).kind, 'Audio');
  for (const url of ['file:///C:/secret.mp4', 'ftp://example.com/x', 'http://127.0.0.1/x', 'http://169.254.169.254/x', 'http://localhost/x', 'https://user:pass@example.com', 'https://example.com:9000/x', 'http://[::ffff:127.0.0.1]/x', '--exec calc']) assert.throws(() => validateDownload({ ...request, url }), url);
  for (const bad of [null, {}, { ...request, kind: 'Other' }, { ...request, format: 'exe' }, { ...request, quality: '4000' }, { ...request, args: ['--exec', 'calc'] }]) assert.throws(() => validateDownload(bad));
});
test('download boundary validates optional playlist, output and network settings', () => {
  const options = {
    playlist: true,
    liveFromStart: false,
    organizeByHost: true,
    embedMetadata: true,
    splitChapters: true,
    subtitleLanguage: 'en-US',
    maxRateKib: 1024,
    nameStyle: 'title-id',
  };
  const validated = validateDownload({ ...request, ...options });
  for (const [key, value] of Object.entries(options)) {
    assert.equal(validated[key as keyof typeof options], value, key);
  }
  assert.equal(validateDownload({ ...request, subtitleLanguage: 'en', maxRateKib: 1, nameStyle: 'title' }).maxRateKib, 1);
  assert.equal(validateDownload({ ...request, maxRateKib: 1048576, nameStyle: 'id' }).nameStyle, 'id');
  for (const invalid of [
    { playlist: 'true' }, { liveFromStart: 1 }, { organizeByHost: [] }, { embedMetadata: 1 }, { splitChapters: {} },
    { subtitleLanguage: 'en.*,.*' }, { subtitleLanguage: '--exec' },
    { maxRateKib: 0 }, { maxRateKib: 1.5 }, { maxRateKib: 1048577 }, { maxRateKib: '1024' },
    { nameStyle: '%(title)s' },
  ]) {
    assert.throws(() => validateDownload({ ...request, ...invalid }), JSON.stringify(invalid));
  }
});
test('DNS address guard rejects local and transition addresses', () => {
  for (const address of ['127.0.0.1', '10.2.3.4', '172.16.1.2', '192.168.1.1', '100.64.1.1', '169.254.169.254', '224.0.0.1', '::1', 'fe80::1', '::ffff:8.8.8.8', '2002:0808:0808::1']) assert.equal(publicAddress(address), false, address);
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '2001:4860:4828:400::']) assert.equal(publicAddress(address), true, address);
});
test('remote titles become bounded Windows filenames', () => {
  assert.equal(downloadName('../CON:<video>|?*'), '.._CON__video____');
  assert.equal(downloadName('NUL.mp4'), 'Download_NUL.mp4');
  assert.equal(downloadName('hello... '), 'hello');
  assert.ok(downloadName('x'.repeat(400)).length <= 120);
  assert.ok(downloadName('').startsWith('Download_'));
});
test('missing bundled download tools fail without enqueuing', async () => {
  const queue = new Downloads(new Engines('nonexistent-test-tools'), () => 'unused');
  await assert.rejects(queue.add(request), /missing/);
  assert.deepEqual(queue.snapshot(), []);
  assert.throws(() => queue.get('missing'), /no longer exists/);
  await queue.close();
});

test('bulk download validation rejects the entire batch before checking tools', async () => {
  const queue = new Downloads(new Engines('nonexistent-test-tools'), () => 'unused');
  let toolChecks = 0;
  let queueUpdates = 0;
  queue.available = async () => { toolChecks++; return false; };
  queue.on('jobs', () => { queueUpdates++; });

  try {
    await assert.rejects(queue.addMany(request));
    await assert.rejects(queue.addMany([]));
    await assert.rejects(queue.addMany([request, { ...request, url: 'file:///C:/private.mp4' }]));
    await assert.rejects(queue.addMany(Array.from({ length: 51 }, (_, n) => ({ ...request, url: `https://example.com/${n}` }))));
    assert.equal(toolChecks, 0);
    assert.equal(queueUpdates, 0);
    assert.deepEqual(queue.snapshot(), []);
  } finally {
    await queue.close();
  }
});

test('concurrent submissions reserve space for a complete batch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-download-batch-test-'));
  const blocked = join(dir, 'not-a-folder');
  const queue = new Downloads(new Engines(dir), () => blocked);
  queue.available = async () => true;
  const batch = (prefix: string) => Array.from({ length: 26 }, (_, n) => ({ ...request, url: `https://example.com/${prefix}/${n}` }));
  const first = batch('first');
  const second = batch('second');

  try {
    await writeFile(blocked, 'file');
    const results = await Promise.allSettled([queue.addMany(first), queue.addMany(second)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const accepted = results[0].status === 'fulfilled' ? first : second;
    assert.deepEqual(queue.snapshot().map(job => job.url), accepted.map(item => item.url));
  } finally {
    await queue.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('download destination failures explain recovery before contacting the link', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-download-test-'));
  try {
    const blocked = join(dir, 'not-a-folder');
    await writeFile(blocked, 'file');
    const queue = new Downloads(new Engines(dir), () => blocked);
    queue.available = async () => true;
    const finished = new Promise<void>(resolve => queue.once('idle', resolve));
    await queue.add({ ...request, url: 'https://8.8.8.8/sample.mp4' });
    await finished;
    const [job] = queue.snapshot();
    assert.equal(job.status, 'failed');
    assert.match(job.message!, /choose another output folder/i);
    assert.doesNotMatch(job.message!, /try another public link/i);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('download slots cancel independently and leave the remaining queue runnable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-download-slots-'));
  try {
    const blocked = join(dir, 'not-a-folder');
    await writeFile(blocked, 'file');
    const queue = new Downloads(new Engines(dir), () => blocked);
    queue.available = async () => true;
    const idle = new Promise<void>(resolve => queue.once('idle', resolve));
    await queue.addMany(Array.from({ length: 3 }, () => request), 2);
    const pending = queue.snapshot();
    assert.deepEqual(pending.map(job => job.status), ['running', 'running', 'queued']);
    queue.cancel(pending[0].id);
    await idle;
    assert.deepEqual(queue.snapshot().map(job => job.status), ['cancelled', 'failed', 'failed']);
    await queue.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('FFmpeg preserves an embedded subtitle stream and attaches cover art to a video', async t => {
  const root = resolve(process.env.AIO_ENGINE_ROOT ?? 'vendor');
  const ffmpeg = join(root, 'ffmpeg/bin/ffmpeg.exe'), ffprobe = join(root, 'ffmpeg/bin/ffprobe.exe');
  if (process.platform !== 'win32' || !await Promise.all([access(ffmpeg), access(ffprobe)]).then(() => true, () => false)) {
    t.skip('Bundled Windows FFmpeg is unavailable');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'aio-download-extras-'));
  try {
    const context = { signal: new AbortController().signal };
    const input = join(dir, 'input.mp4'), artwork = join(dir, 'cover.jpg'), subtitle = join(dir, 'captions.srt');
    await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=32x32:d=1', '-c:v', 'libx264', input], context);
    await run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=32x32', '-frames:v', '1', '-update', '1', artwork], context);
    await writeFile(subtitle, '1\n00:00:00,000 --> 00:00:00,700\nDownload test\n');
    const result = await new Engines(root).convert({ id: 'download:mp4', input: 'media', output: 'mp4', engine: 'ffmpeg', family: 'Video' }, input, join(dir, 'converted'), defaults, { ...context, artwork, subtitle });
    const probe = JSON.parse(await run(ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', result.path], context));
    assert.ok(probe.streams.some((stream: { codec_name: string }) => stream.codec_name === 'mov_text'));
    assert.ok(probe.streams.some((stream: { disposition?: { attached_pic: number } }) => stream.disposition?.attached_pic === 1));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
