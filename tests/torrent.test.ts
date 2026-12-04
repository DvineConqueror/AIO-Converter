import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { downloadTorrent, torrentAvailable, validateMagnet } from '../src/core/torrent';

test('magnet links retain a v1 hash and discard unsafe or unintended endpoints', () => {
  const canonical = 'magnet:?xt=urn:btih:' + '0'.repeat(40);
  assert.equal(validateMagnet('magnet:?xt=urn:btih:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), canonical);
  assert.equal(validateMagnet(canonical + '&xs=https://example.com/file&tr=http://127.0.0.1/announce'), canonical);
  assert.throws(() => validateMagnet('magnet:?xt=urn:btmh:1220' + 'a'.repeat(64)), /v1 info hash/);
  assert.throws(() => validateMagnet('http://example.com/file.torrent'), /magnet link/);
});

test('Windows aria2 verifies a synthetic multi-file torrent and rejects reserved paths', async t => {
  const root = resolve(process.env.AIO_ENGINE_ROOT ?? 'vendor');
  if (!await torrentAvailable(root)) { t.skip('Bundled Windows aria2 is unavailable.'); return; }
  const temporary = await mkdtemp(join(tmpdir(), 'aio-torrent-test-'));
  try {
    const payload = Buffer.from('Fixture generated for AIO Torrent.');
    const hash = createHash('sha1').update(payload).digest();
    const source = join(temporary, 'fixture.torrent');
    const stage = join(temporary, 'stage');
    const signal = new AbortController().signal;
    const encodedFile = (name: string, length: number) => 'd6:lengthi' + length + 'e4:pathl' + Buffer.byteLength(name) + ':' + name + 'ee';
    const metadata = (name: string) => Buffer.concat([
      Buffer.from('d4:infod5:filesl' + encodedFile(name, 7) + encodedFile('second.txt', payload.length - 7) +
        'e4:name7:fixture12:piece lengthi16384e6:pieces20:'),
      hash,
      Buffer.from('7:privatei1eee')
    ]);

    await writeFile(source, metadata('CON .txt'));
    await assert.rejects(downloadTorrent(root, { torrentPath: source }, stage, signal, () => {}), /unsafe Windows file name/);
    await writeFile(source, metadata('first.txt'));
    await mkdir(join(stage, 'fixture'));
    await writeFile(join(stage, 'fixture', 'first.txt'), payload.subarray(0, 7));
    await writeFile(join(stage, 'fixture', 'second.txt'), payload.subarray(7));
    const output = await downloadTorrent(root, { torrentPath: source }, stage, signal, () => {});
    assert.deepEqual(output.map(file => [file.folders, file.name]), [
      [['fixture'], 'first.txt'], [['fixture'], 'second.txt']
    ]);
    const actual = await Promise.all(output.map(file => readFile(file.path)));
    assert.deepEqual(Buffer.concat(actual), payload);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
