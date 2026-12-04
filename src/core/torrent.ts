import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { publicAddress } from './direct-download';
import { inspectExtracted, safeEntry } from './files';
import { run } from './process';

type Bencode = Buffer | number | Bencode[] | Map<string, Bencode>;
type TorrentSource = { magnet?: string; torrentPath?: string };
type TorrentFile = { path: string; name: string; folders: string[] };
const executable = (root: string) => join(root, 'aria2', 'aria2c.exe');
const metadataLimit = 4 * 1024 ** 2;
const maxFiles = 1000;
const maxBytes = 20 * 1024 ** 3;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function torrentAvailable(root: string): Promise<boolean> {
  return lstat(executable(root)).then(file => file.isFile(), () => false);
}

function tracker(value: string): URL | undefined {
  if (value.length > 2048) return;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (['udp:', 'http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      (isIP(host) ? publicAddress(host) : host.includes('.'))) return url;
  } catch {}
}

export function validateMagnet(value: unknown): string {
  const invalid = () => new Error('Enter a BitTorrent magnet link with a valid v1 info hash.');
  if (typeof value !== 'string' || value.length > 8192) throw invalid();
  const url = URL.parse(value.trim());
  if (!url || url.protocol !== 'magnet:' || url.pathname || url.host || url.hash) throw invalid();
  const hash = url.searchParams.getAll('xt').find(id => /^urn:btih:(?:[0-9a-f]{40}|[a-z2-7]{32})$/i.test(id))?.slice(9);
  if (!hash) throw invalid();
  let hex = hash.toLowerCase();
  if (hash.length === 32) {
    const bytes = [];
    let bits = 0, count = 0;
    for (const char of hash.toUpperCase()) {
      bits = (bits << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char);
      count += 5;
      if (count >= 8) { count -= 8; bytes.push((bits >>> count) & 255); }
    }
    hex = Buffer.from(bytes).toString('hex');
  }
  const clean = new URL('magnet:?xt=urn:btih:' + hex);
  const name = url.searchParams.get('dn');
  if (name && name.length <= 120) clean.searchParams.set('dn', name);
  for (const value of url.searchParams.getAll('tr').slice(0, 24)) {
    const endpoint = tracker(value);
    if (endpoint) clean.searchParams.append('tr', endpoint.href);
  }
  clean.search = clean.search.replace('urn%3Abtih%3A', 'urn:btih:');
  return clean.href;
}

async function publicTrackers(values: URL[]): Promise<string[]> {
  const checked = await Promise.all(values.slice(0, 24).map(async url => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const resolved = await lookup(host, { all: true }).catch(() => []);
    return resolved.length && resolved.every(answer => publicAddress(answer.address)) ? url.href : undefined;
  }));
  return [...new Set(checked.filter(value => value !== undefined))];
}

function decodeTorrent(bytes: Buffer): Map<string, Bencode> {
  let offset = 0, nodes = 0;
  const invalid = () => new Error('The torrent metadata is malformed or uses an unsupported format.');
  function parse(depth: number): Bencode {
    if (depth > 32 || ++nodes > 50000 || offset >= bytes.length) throw invalid();
    const next = bytes[offset];
    if (next === 0x64 || next === 0x6c) {
      offset++;
      if (next === 0x6c) {
        const list: Bencode[] = [];
        while (bytes[offset] !== 0x65) list.push(parse(depth + 1));
        offset++;
        return list;
      }
      const dict = new Map<string, Bencode>();
      let previous: Buffer | undefined;
      while (bytes[offset] !== 0x65) {
        const key = parse(depth + 1);
        if (!Buffer.isBuffer(key) || previous && previous.compare(key) >= 0) throw invalid();
        previous = key;
        dict.set(key.toString('latin1'), parse(depth + 1));
      }
      offset++;
      return dict;
    }
    if (next === 0x69) {
      const end = bytes.indexOf(0x65, ++offset);
      if (end === -1 || end - offset > 17) throw invalid();
      const literal = bytes.toString('latin1', offset, end);
      const value = Number(literal);
      if (!/^(?:0|-?[1-9]\d*)$/.test(literal) || !Number.isSafeInteger(value)) throw invalid();
      offset = end + 1;
      return value;
    }
    const colon = bytes.indexOf(0x3a, offset);
    if (colon === -1 || colon - offset > 7) throw invalid();
    const literal = bytes.toString('latin1', offset, colon);
    if (!/^(?:0|[1-9]\d*)$/.test(literal)) throw invalid();
    const start = colon + 1;
    offset = start + Number(literal);
    if (offset > bytes.length) throw invalid();
    return bytes.subarray(start, offset);
  }
  const torrent = parse(0);
  if (!(torrent instanceof Map) || offset !== bytes.length) throw invalid();
  return torrent;
}

function encode(value: Bencode): Buffer {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(value.length + ':'), value]);
  if (typeof value === 'number') return Buffer.from('i' + value + 'e');
  if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(encode), Buffer.from('e')]);
  const content = [...value].flatMap(([key, item]) => [encode(Buffer.from(key, 'latin1')), encode(item)]);
  return Buffer.concat([Buffer.from('d'), ...content, Buffer.from('e')]);
}

async function readMetadata(path: string) {
  if (!isAbsolute(path) || extname(path).toLowerCase() !== '.torrent' || !(await lstat(path)).isFile()) {
    throw new Error('Choose a regular .torrent file.');
  }
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(metadataLimit + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > metadataLimit) throw new Error('Torrent metadata exceeds the 4 MiB limit.');
    return decodeTorrent(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

function pathPart(value: Bencode | undefined): string {
  if (!Buffer.isBuffer(value)) throw new Error('Torrent contains an invalid file name.');
  const name = utf8.decode(value);
  const stem = name.split('.', 1)[0].trimEnd();
  if (name.length > 120 || name.startsWith(' ') || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(name) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/i.test(stem) ||
    /\.aria2$/i.test(name)) {
    throw new Error('Torrent contains an unsafe Windows file name.');
  }
  safeEntry(name);
  return name;
}

function torrentFiles(info: Map<string, Bencode>) {
  const root = pathPart(info.get('name.utf-8') ?? info.get('name'));
  const entries = info.get('files');
  const files: { parts: string[]; bytes: number }[] = [];
  const names = new Set<string>(), directories = new Set<string>();
  let total = 0;
  function add(parts: string[], length: Bencode | undefined) {
    if (typeof length !== 'number' || length < 0) throw new Error('Torrent contains an invalid file size.');
    if (parts.length > 12 || parts.join('/').length > 220) throw new Error('Torrent contains a file path that is too long.');
    const folded = parts.map(part => part.normalize('NFC').toUpperCase());
    const key = folded.join('/');
    if (names.has(key) || directories.has(key)) throw new Error('Torrent contains conflicting file paths.');
    for (let index = 1; index < parts.length; index++) {
      const directory = folded.slice(0, index).join('/');
      if (names.has(directory)) throw new Error('Torrent contains conflicting file paths.');
      directories.add(directory);
    }
    names.add(key);
    files.push({ parts, bytes: length });
    total += length;
    if (total > maxBytes) throw new Error('Torrent exceeds the 20 GiB download limit.');
  }
  if (entries !== undefined) {
    if (!Array.isArray(entries) || !entries.length || entries.length > maxFiles || info.has('length')) {
      throw new Error('Torrent contains an invalid file list or exceeds the 1,000-file limit.');
    }
    for (const file of entries) {
      if (!(file instanceof Map) || file.has('symlink path') || file.has('symlink path.utf-8') ||
        Buffer.isBuffer(file.get('attr')) && String(file.get('attr')).includes('l')) {
        throw new Error('Torrent links and non-file entries are unsupported.');
      }
      const parts = file.get('path.utf-8') ?? file.get('path');
      if (!Array.isArray(parts) || !parts.length) throw new Error('Torrent contains an empty file path.');
      add([root, ...parts.map(pathPart)], file.get('length'));
    }
  } else {
    add([root], info.get('length'));
  }
  const pieces = info.get('pieces'), pieceLength = info.get('piece length');
  if (!total || !Buffer.isBuffer(pieces) || typeof pieceLength !== 'number' ||
    pieceLength <= 0 || pieceLength > 64 * 1024 ** 2 || pieces.length !== 20 * Math.ceil(total / pieceLength)) {
    throw new Error('Torrent does not contain valid BitTorrent v1 piece hashes.');
  }
  return { files, total };
}

function announceValues(metadata: Map<string, Bencode>): URL[] {
  const first = metadata.get('announce');
  const list = metadata.get('announce-list');
  const tiers = Array.isArray(list) ? list.flat(1) : [];
  return [first, ...tiers].flatMap(value => {
    const endpoint = Buffer.isBuffer(value) ? tracker(value.toString('utf8')) : undefined;
    return endpoint ? [endpoint] : [];
  });
}

export async function downloadTorrent(
  root: string,
  source: TorrentSource,
  staging: string,
  signal: AbortSignal,
  onProgress: (progress: number) => void
): Promise<TorrentFile[]> {
  if (!!source.magnet === !!source.torrentPath) throw new Error('Choose one magnet link or .torrent file.');
  if (!await torrentAvailable(root)) throw new Error('The aria2 torrent engine is missing.');
  await mkdir(staging, { recursive: true });
  if (!(await lstat(staging)).isDirectory()) throw new Error('Torrent staging must be a regular folder.');
  await inspectExtracted(staging);
  const work = await mkdtemp(join(dirname(staging), 'aio-torrent-meta-'));
  try {
    const common = [
      '--no-conf=true', '--no-netrc=true', '--enable-rpc=false', '--bt-enable-lpd=false',
      '--enable-color=false', '--console-log-level=warn', '--summary-interval=5',
      '--follow-torrent=false', '--follow-metalink=false', '--check-integrity=true',
      '--seed-time=0', '--bt-hash-check-seed=false', '--max-upload-limit=64K', '--bt-max-peers=50',
      '--bt-tracker-connect-timeout=15', '--bt-tracker-timeout=20', '--file-allocation=none',
      '--auto-file-renaming=false', '--allow-overwrite=false', '--continue=true',
      '--dht-file-path=' + join(work, 'dht.dat'), '--dht-file-path6=' + join(work, 'dht6.dat')
    ];
    let path = source.torrentPath;
    let magnetHash: string | undefined;
    let magnetTrackers: string[] = [];
    if (source.magnet) {
      const magnet = new URL(validateMagnet(source.magnet));
      magnetHash = magnet.searchParams.get('xt')!.slice(9);
      magnetTrackers = await publicTrackers(magnet.searchParams.getAll('tr').map(value => new URL(value)));
      const uri = 'magnet:?xt=urn:btih:' + magnetHash +
        magnetTrackers.map(value => '&tr=' + encodeURIComponent(value)).join('');
      await run(executable(root), [
        ...common, '--dir=' + work, '--bt-metadata-only=true', '--bt-save-metadata=true',
        '--bt-stop-timeout=120', '--', uri
      ], { signal }, { cwd: work, timeout: 2 * 60 * 1000 });
      path = join(work, magnetHash + '.torrent');
    }
    const metadata = await readMetadata(path!);
    const info = metadata.get('info');
    if (!(info instanceof Map)) throw new Error('Torrent is missing its BitTorrent v1 information dictionary.');
    if (magnetHash && createHash('sha1').update(encode(info)).digest('hex') !== magnetHash) {
      throw new Error('The downloaded torrent metadata does not match the magnet link.');
    }
    const { files, total } = torrentFiles(info);
    const trackers = [...new Set([...magnetTrackers, ...await publicTrackers(announceValues(metadata))])];
    // Keep the hashed info dictionary and checked trackers; ignore optional web seeds and bootstrap nodes.
    const safeMetadata = new Map<string, Bencode>();
    if (trackers.length) {
      safeMetadata.set('announce', Buffer.from(trackers[0]));
      safeMetadata.set('announce-list', trackers.map(url => [Buffer.from(url)]));
    }
    safeMetadata.set('info', info);
    const manifest = join(work, 'payload.torrent');
    signal.throwIfAborted();
    await writeFile(manifest, encode(safeMetadata), { flag: 'wx' });
    let progress = -1;
    await run(executable(root), [
      ...common, '--dir=' + staging, '--bt-stop-timeout=180', '--torrent-file=' + manifest
    ], { signal }, { cwd: work, timeout: 2 * 60 * 60 * 1000, onLine(line) {
      const match = /\((\d{1,3})%\)/.exec(line);
      if (!match) return;
      const next = Math.min(99, Number(match[1]));
      if (next > progress) { progress = next; onProgress(next); }
    } });
    const output = await inspectExtracted(staging);
    if (output.files !== files.length || output.bytes !== total) throw new Error('Torrent output did not match its file list.');
    return await Promise.all(files.map(async ({ parts, bytes }) => {
      const path = join(staging, ...parts);
      const item = await lstat(path);
      if (!item.isFile() || item.size !== bytes) throw new Error('Torrent output did not match its file list.');
      return { path, name: parts.at(-1)!, folders: parts.slice(0, -1) };
    }));
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}
