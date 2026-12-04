import { lookup } from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { get as httpsGet } from 'node:https';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const byteLimit = 10 * 1024 ** 3;
const redirectLimit = 5;
const idleTimeout = 20_000;
const totalTimeout = 2 * 60 * 60 * 1000;

export function publicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      a === 100 && b >= 64 && b <= 127 || a === 169 && b === 254 ||
      a === 172 && b >= 16 && b <= 31 ||
      a === 192 && (b === 168 || b === 0 || b === 88 && c === 99) ||
      a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) ||
      a === 203 && b === 0 && c === 113);
  }
  // Exclude local and transition namespaces that can embed a private IPv4 destination.
  return isIP(address) === 6 && /^[23][0-9a-f]{3}:/i.test(address) &&
    !/^(?:2002:|2001:(?::|0{0,3}[0-9a-f]:|0*db8:)|3fff:(?::|0?[0-9a-f]{1,3}:))/i.test(address);
}

function getResponse(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
    url.port && !['80', '443'].includes(url.port)) {
    throw new Error('Use a public HTTP or HTTPS link without credentials or a custom port.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) ? !publicAddress(host) : !host.includes('.')) {
    throw new Error('Private network links are not supported.');
  }
  const get = url.protocol === 'https:' ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    const request = get(url, {
      agent: false,
      signal,
      headers: { 'Accept-Encoding': 'identity' },
      lookup(hostname, options, done) {
        // Supply the checked results to the socket so it cannot resolve the hostname a second time.
        void lookup(hostname, { all: true }).then(addresses => {
          const first = addresses[0];
          if (!first || addresses.some(({ address }) => !publicAddress(address))) {
            done(new Error('This link resolves to a private or unsupported network address.'), []);
            return;
          }
          done(null, options.all ? addresses : first.address, first.family);
        }, error => done(error, []));
      }
    }, resolve);
    request.once('error', reject);
    request.setTimeout(idleTimeout, () => request.destroy(new Error('The download server stopped responding.')));
  });
}

function decodeName(name: string): string {
  try { return decodeURIComponent(name); } catch { return name; }
}

function fileName(url: URL, disposition = ''): string {
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(disposition)?.[1].trim();
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(disposition);
  const suggested = encoded ? decodeName(encoded) : plain?.[1] ?? plain?.[2] ?? decodeName(url.pathname.split('/').at(-1) ?? '');
  const base = suggested.trim().split(/[/\\]/).at(-1);
  return !base || base === '.' || base === '..' ? 'download' : base;
}

export async function downloadDirect(
  url: string,
  staging: string,
  signal: AbortSignal,
  onProgress: (progress: number) => void
): Promise<{ path: string; name: string }> {
  const active = AbortSignal.any([signal, AbortSignal.timeout(totalTimeout)]);
  let current = new URL(url);
  for (let redirects = 0; redirects <= redirectLimit; redirects++) {
    active.throwIfAborted();
    const response = await getResponse(current, active);
    if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
      response.destroy();
      if (!response.headers.location) throw new Error('The server sent a redirect without a destination.');
      current = new URL(response.headers.location, current);
      continue;
    }
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error(`The download server returned HTTP ${response.statusCode}.`);
    }
    const total = Number(response.headers['content-length']);
    if (total > byteLimit) {
      response.destroy();
      throw new Error('This file exceeds the 10 GB download limit.');
    }
    const path = join(staging, 'direct-download');
    let received = 0;
    let progress = -1;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > byteLimit) {
          done(new Error('This file exceeds the 10 GB download limit.'));
          return;
        }
        const next = total > 0 ? Math.min(99, Math.floor(100 * received / total)) : 0;
        if (next !== progress) {
          progress = next;
          onProgress(progress);
        }
        done(null, chunk);
      }
    });
    await pipeline(response, meter, createWriteStream(path, { flags: 'wx' }), { signal: active });
    return { path, name: fileName(current, response.headers['content-disposition']) };
  }
  throw new Error('The download link redirected too many times.');
}
