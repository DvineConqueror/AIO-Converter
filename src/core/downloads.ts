import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { downloadFormats, embeddedSubtitleContainers, thumbnailContainers, type DownloadJob, type DownloadRequest } from '../shared/types';
import { defaults } from '../shared/capabilities';
import { checkOutputFolder, outputError, OutputFolderError, publish } from './files';
import { Cancelled, run } from './process';
import { Engines } from './engines';
import { downloadGallery, galleryAvailable } from './gallery';
import { downloadDirect, publicAddress } from './direct-download';
import { downloadTorrent, torrentAvailable, validateMagnet } from './torrent';
export { publicAddress } from './direct-download';

const queueLimit = 50;
type QueuedDownload = DownloadJob & { destination: string; torrentPath?: string };
const downloadFlags = ['playlist', 'liveFromStart', 'organizeByHost', 'embedMetadata', 'embedThumbnail', 'splitChapters'] as const;

export function validateDownload(value: unknown): DownloadRequest {
  if (!value || typeof value !== 'object') throw new Error('Enter a public video or audio link.');
  const r = value as DownloadRequest;
  if (Object.keys(r).some(k => !['url', 'kind', 'format', 'quality', 'sponsorBlock', 'subtitleLanguage', 'subtitleFormat', 'subtitleMode', 'maxRateKib', 'nameStyle', ...downloadFlags].includes(k)) ||
    !['Video', 'Audio', 'Gallery', 'File', 'Torrent'].includes(r.kind) || !downloadFormats[r.kind]?.includes(r.format as never) ||
    !['best', '2160', '1440', '1080', '720', '480'].includes(r.quality) || typeof r.url !== 'string' || r.url.length > 4096 ||
    downloadFlags.some(flag => r[flag] !== undefined && typeof r[flag] !== 'boolean') ||
    r.subtitleLanguage !== undefined && (typeof r.subtitleLanguage !== 'string' || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/i.test(r.subtitleLanguage)) ||
    r.subtitleFormat !== undefined && !['srt', 'vtt', 'ass'].includes(r.subtitleFormat) ||
    r.subtitleMode !== undefined && !['sidecar', 'embedded'].includes(r.subtitleMode) ||
    r.subtitleMode === 'embedded' && (!embeddedSubtitleContainers.includes(r.format) || r.splitChapters) ||
    r.embedThumbnail && !thumbnailContainers.includes(r.format) ||
    r.sponsorBlock !== undefined && !['off', 'mark', 'remove'].includes(r.sponsorBlock) ||
    r.maxRateKib !== undefined && (!Number.isInteger(r.maxRateKib) || r.maxRateKib < 1 || r.maxRateKib > 1048576) ||
    r.nameStyle !== undefined && !['title', 'title-id', 'id'].includes(r.nameStyle)) throw new Error('Invalid download settings.');
  if (r.kind === 'Torrent') return { url: validateMagnet(r.url.trim()), kind: r.kind, format: r.format, quality: 'best', organizeByHost: r.organizeByHost };
  let url: URL;
  try { url = new URL(r.url.trim()); } catch { throw new Error('Enter a complete https:// or http:// link.'); }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !isIP(hostname) && !hostname.includes('.') || url.port && !['80', '443'].includes(url.port)) throw new Error('Use a public HTTP or HTTPS link without credentials or a custom port.');
  if (isIP(hostname) && !publicAddress(hostname)) throw new Error('Private network links are not supported.');
  url.hash = '';
  const { kind, format, quality, playlist, liveFromStart, organizeByHost, embedMetadata, embedThumbnail, splitChapters, sponsorBlock, subtitleLanguage, subtitleFormat, subtitleMode, maxRateKib, nameStyle } = r;
  return { url: url.href, kind, format, quality, playlist, liveFromStart, organizeByHost, embedMetadata, embedThumbnail, splitChapters, sponsorBlock, subtitleLanguage, subtitleFormat, subtitleMode, maxRateKib, nameStyle };
}
export function downloadName(title: string): string {
  let name = title.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/g, '').slice(0, 120).replace(/[. ]+$/g, '');
  if (!name || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) name = `Download_${name || 'media'}`;
  return name;
}
export class Downloads extends EventEmitter {
  private jobs: QueuedDownload[] = [];
  private active = new Map<string, AbortController>();
  private concurrency = 1;
  private closing = false;
  constructor(private engines: Engines, private destination: () => string) { super(); }
  get busy() { return this.active.size > 0; }
  snapshot() { return this.jobs.map(({ destination, torrentPath, ...job }) => job); }
  get(id: unknown) { const job = this.jobs.find(j => typeof id === 'string' && j.id === id); if (!job) throw new Error('Download no longer exists.'); return job; }
  private changed() { this.emit('jobs', this.snapshot()); }
  async available() {
    return Promise.all(['yt-dlp/yt-dlp.exe', 'deno/deno.exe', 'ffmpeg/bin/ffmpeg.exe', 'ffmpeg/bin/ffprobe.exe'].map(p => access(join(this.engines.root, p)))).then(() => true, () => false);
  }
  async galleryAvailable() { return galleryAvailable(this.engines.root); }
  async torrentAvailable() { return torrentAvailable(this.engines.root); }
  async add(value: unknown) { await this.addMany([value]); }
  async addMany(values: unknown, concurrency?: unknown) {
    if (!Array.isArray(values) || !values.length || values.length > queueLimit) throw new Error('Enter between 1 and 50 links.');
    await this.enqueue(Array.from(values, validateDownload), concurrency);
  }
  async addTorrentFiles(paths: string[], organizeByHost: unknown, concurrency: unknown) {
    if (typeof organizeByHost !== 'boolean' || !paths.length || paths.length > queueLimit) throw new Error('Choose between 1 and 50 torrent files.');
    await this.enqueue(paths.map(torrentPath => ({ url: '', torrentPath, kind: 'Torrent', format: 'original', quality: 'best', organizeByHost })), concurrency);
  }
  private async enqueue(requests: (DownloadRequest & { torrentPath?: string })[], concurrency: unknown) {
    if (concurrency !== undefined && (typeof concurrency !== 'number' || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4)) throw new Error('Choose between 1 and 4 simultaneous downloads.');
    if (this.closing || this.jobs.length + requests.length > queueLimit) throw new Error('Remove finished downloads before adding more (limit 50).');
    const jobs = requests.map(request => ({
      ...request,
      id: randomUUID(),
      name: request.torrentPath ? downloadName(basename(request.torrentPath, '.torrent'))
        : request.kind === 'Torrent' ? downloadName(new URL(request.url).searchParams.get('dn') ?? 'Torrent') : new URL(request.url).hostname,
      status: 'queued' as const,
    }));
    const destination = this.destination();
    if (jobs.some(job => job.kind === 'Video' || job.kind === 'Audio') && !await this.available()) throw new Error('Download tools are missing. Reinstall the full app.');
    if (jobs.some(job => job.kind === 'Gallery') && !await this.galleryAvailable()) throw new Error('Gallery tools are missing. Reinstall the full app.');
    if (jobs.some(job => job.kind === 'Torrent') && !await this.torrentAvailable()) throw new Error('BitTorrent tools are missing. Reinstall the full app.');
    if (this.closing || this.jobs.length + jobs.length > queueLimit) throw new Error('Download queue is full or closing.');
    // DNS is checked at execution too, since queued links may wait before use.
    if (typeof concurrency === 'number') this.concurrency = concurrency;
    this.jobs.push(...jobs.map(job => ({ ...job, destination })));
    this.changed(); void this.pump();
  }
  cancel(id: unknown) {
    const j = this.get(id);
    if (j.status === 'running') { j.message = 'Cancelling…'; this.active.get(j.id)?.abort(); }
    else if (j.status === 'queued') j.status = 'cancelled';
    this.changed();
  }
  retry(id: unknown) {
    const j = this.get(id);
    if (this.closing || !['failed', 'cancelled'].includes(j.status)) throw new Error('Only failed or cancelled downloads can be retried.');
    j.destination = this.destination();
    j.status = 'queued'; j.message = undefined; j.progress = undefined; this.changed(); void this.pump();
  }
  remove(id: unknown) { const j = this.get(id); if (['running', 'queued'].includes(j.status)) throw new Error('Cancel this download first.'); this.jobs = this.jobs.filter(v => v !== j); this.changed(); }
  async close() {
    this.closing = true; for (const j of this.jobs) if (j.status === 'queued') j.status = 'cancelled';
    if (!this.busy) return;
    const idle = new Promise<void>(resolve => this.once('idle', resolve));
    for (const controller of this.active.values()) controller.abort();
    await idle;
  }
  private pump() {
    while (!this.closing && this.active.size < this.concurrency) {
      const job = this.jobs.find(candidate => candidate.status === 'queued');
      if (!job) return;
      const controller = new AbortController();
      this.active.set(job.id, controller);
      job.status = 'running';
      job.message = 'Connecting…';
      this.changed();
      void this.runJob(job, controller.signal).finally(() => {
        this.active.delete(job.id);
        this.changed();
        this.pump();
        if (!this.busy) this.emit('idle');
      });
    }
  }

  private async runJob(job: QueuedDownload, signal: AbortSignal) {
    let dir: string | undefined;
    try {
      const host = job.kind === 'Torrent' ? 'BitTorrent' : new URL(job.url).hostname;
      const destination = job.organizeByHost ? join(job.destination, downloadName(host)) : job.destination;
      await checkOutputFolder(destination);
      if (signal.aborted) throw new Cancelled();
      if (job.kind !== 'File' && job.kind !== 'Torrent') {
        const addresses = await lookup(host.replace(/^\[|\]$/g, ''), { all: true });
        if (!addresses.length || addresses.some(a => !publicAddress(a.address))) throw new Error('This link resolves to a private or unsupported network address.');
      }
      if (signal.aborted) throw new Cancelled();
      dir = await mkdtemp(join(tmpdir(), 'aio-download-'));
      if (job.kind === 'Torrent') {
        job.message = 'Connecting to peers…';
        this.changed();
        const staging = join(dir, 'torrent');
        const source = job.torrentPath ? { torrentPath: job.torrentPath } : { magnet: job.url };
        const files = await downloadTorrent(this.engines.root, source, staging, signal, progress => {
          job.message = 'Downloading from peers…';
          job.progress = progress;
          this.changed();
        });
        const single = files.length === 1 && files[0].folders.length === 0 ? files[0] : undefined;
        if (single) job.name = single.name;
        job.outputPath = await publish(single?.path ?? staging, destination, single?.name ?? job.name, !single, signal).catch(error => { throw outputError(error); });
      } else if (job.kind === 'File') {
        job.message = 'Downloading…';
        this.changed();
        const file = await downloadDirect(job.url, dir, signal, progress => { job.progress = progress; this.changed(); });
        const suffix = extname(file.name);
        job.name = /^[.][a-z\d]{1,12}$/i.test(suffix) ? `${downloadName(file.name.slice(0, -suffix.length))}${suffix}` : downloadName(file.name);
        job.outputPath = await publish(file.path, destination, job.name, false, signal).catch(error => { throw outputError(error); });
      } else if (job.kind === 'Gallery') {
        job.message = 'Saving gallery…';
        this.changed();
        const staging = join(dir, 'gallery');
        await downloadGallery(this.engines.root, job.url, staging, signal);
        job.outputPath = await publish(staging, destination, `${downloadName(host)} gallery`, true, signal).catch(error => { throw outputError(error); });
      } else {
        job.outputPath = await this.downloadMedia(job, dir, destination, host, signal);
      }
      job.status = 'completed'; job.progress = 100; job.message = undefined;
    } catch (error) {
      job.status = signal.aborted || error instanceof Cancelled ? 'cancelled' : 'failed';
      const message = (error as Error).message.slice(-2500);
      const linkHint = 'Check the source and download options, or try another public link.';
      job.message = job.status === 'cancelled' ? undefined
        : error instanceof OutputFolderError ? message : `${message}\n${linkHint}`;
    } finally { if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {}); }
  }

  private async downloadMedia(job: DownloadJob, dir: string, destination: string, host: string, signal: AbortSignal) {
    const video = job.quality === 'best' ? 'bv*+ba/b' : `bv*[height<=?${job.quality}]+ba/b[height<=?${job.quality}]`;
    const names = new Map<number, string>();
    const completed = new Set<string>();
    await run(join(this.engines.root, 'yt-dlp/yt-dlp.exe'), [
      '--ignore-config', '--no-plugin-dirs', '--no-update', '--no-remote-components', '--no-simulate', '--no-cache-dir',
      ...(job.playlist ? ['--yes-playlist', '--playlist-items', '1:50'] : ['--no-playlist', '--playlist-items', '1']),
      '--no-colors', '--newline', '--no-warnings', '--encoding', 'utf-8', '--socket-timeout', '20', '--retries', '3', '--fragment-retries', '3', '--max-filesize', '10G',
      ...(job.liveFromStart ? ['--live-from-start'] : ['--match-filters', '!is_live']),
      ...(job.maxRateKib ? ['--limit-rate', `${job.maxRateKib}K`] : []),
      ...(job.embedMetadata ? ['--embed-metadata'] : []),
      ...(job.embedThumbnail ? ['--write-thumbnail', '--convert-thumbnails', 'jpg'] : ['--no-write-thumbnail']),
      ...(job.subtitleLanguage ? ['--write-subs', '--write-auto-subs', '--sub-langs', `^${job.subtitleLanguage}$`, '--convert-subs', job.subtitleFormat ?? 'srt'] : []),
      ...(job.sponsorBlock === 'mark' ? ['--sponsorblock-mark', 'sponsor,selfpromo', '--embed-chapters'] :
        job.sponsorBlock === 'remove' ? ['--sponsorblock-remove', 'sponsor,selfpromo'] : []),
      ...(job.splitChapters ? ['--split-chapters', '--output', `chapter:${join(dir, 'source-%(autonumber)05d-chapter-%(section_number)05d.%(ext)s')}`] : []),
      '--js-runtimes', `deno:${join(this.engines.root, 'deno/deno.exe')}`, '--ffmpeg-location', join(this.engines.root, 'ffmpeg/bin'),
      '--format', job.kind === 'Audio' ? 'ba/b' : video, '--merge-output-format', 'mkv', '--no-write-info-json',
      '--print', 'before_dl:AIO_TITLE:%(autonumber)d:%(.{title,id,playlist_title})j', '--print', 'after_move:AIO_FILE:%(filepath)j',
      '--progress', '--progress-template', 'download:AIO_PROGRESS:%(progress._percent_str)s',
      '--output', join(dir, 'source-%(autonumber)05d.%(ext)s'), '--', job.url
    ], { signal }, { cwd: dir, timeout: 2 * 60 * 60 * 1000, onLine: line => {
      const title = /^AIO_TITLE:(\d+):(.*)$/.exec(line);
      if (title) {
        try {
          const media = JSON.parse(title[2]) as { title?: string; id?: string; playlist_title?: string };
          const label = job.nameStyle === 'id' ? media.id : job.nameStyle === 'title-id' && media.id ? `${media.title ?? 'Media'} [${media.id}]` : media.title;
          if (typeof label === 'string') names.set(Number(title[1]), downloadName(label));
          if (!job.playlist && names.size) job.name = names.values().next().value ?? host;
          if (job.playlist && typeof media.playlist_title === 'string') job.name = downloadName(media.playlist_title);
        } catch { /* A title is optional. */ }
      }
      if (line.startsWith('AIO_FILE:')) {
        try {
          const path = JSON.parse(line.slice(9));
          if (typeof path === 'string') completed.add(path);
        } catch { /* The staging inventory still validates reported media paths. */ }
      }
      if (!job.playlist && line.startsWith('AIO_PROGRESS:')) { const p = Number.parseFloat(line.slice(13)); if (Number.isFinite(p)) job.progress = Math.min(79, Math.round(p * .79)); }
      job.message = 'Downloading…'; this.changed();
    } });
    return this.convertDownloads(job, dir, destination, names, completed, signal);
  }

  private async convertDownloads(job: DownloadJob, dir: string, destination: string, names: Map<number, string>, completed: Set<string>, signal: AbortSignal) {
    const entries = (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name).sort();
    const subtitles = entries.filter(name => /^source-\d{5}\.[a-z0-9-]+\.(srt|vtt|ass)$/i.test(name));
    const sidecars = job.subtitleMode === 'embedded' ? [] : subtitles;
    const originals = new Set(entries.filter(name => completed.has(join(dir, name))).map(name => /^source-(\d{5})\.[a-z0-9]+$/i.exec(name)?.[1]));
    const outputs = entries.flatMap(name => {
      const match = /^source-(\d{5})(?:-chapter-(\d{5}))?\.([a-z0-9]+)$/i.exec(name);
      if (!match || !originals.has(match[1]) || !match[2] && !completed.has(join(dir, name)) || ['part', 'temp', 'ytdl'].includes(match[3].toLowerCase())) return [];
      return [{ name, index: Number(match[1]), chapter: match[2] ? Number(match[2]) : undefined }];
    });
    const chapterIndices = new Set(outputs.filter(file => file.chapter !== undefined).map(file => file.index));
    const files = outputs.filter(file => file.chapter !== undefined || !chapterIndices.has(file.index));
    if (!files.length) throw new Error('No complete media file was returned.');
    if (files.length > 500) throw new Error('This download contains more than 500 media files.');
    const group = job.playlist || job.splitChapters || files.length > 1 || sidecars.length > 0;
    const staging = join(dir, 'finished');
    await mkdir(staging);
    job.message = `Converting to ${job.format.toUpperCase()}…`;
    job.progress = 80;
    this.changed();
    let singlePath = '';
    for (const [index, file] of files.entries()) {
      const input = join(dir, file.name);
      const options = { ...defaults };
      if (job.kind === 'Video' && job.quality !== 'best') {
        const probe = JSON.parse(await run(join(this.engines.root, 'ffmpeg/bin/ffprobe.exe'), ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_streams', '-of', 'json', input], { signal }));
        if (probe.streams?.some((s: { codec_type: string; height: number }) => s.codec_type === 'video' && s.height > Number(job.quality))) options.height = Number(job.quality);
      }
      const mediaName = downloadName(names.get(file.index) ?? job.name);
      const stem = `${job.playlist ? `${String(file.index).padStart(2, '0')} - ` : ''}${mediaName}${file.chapter === undefined ? '' : ` - Chapter ${file.chapter}`}`;
      const sourceStem = `source-${String(file.index).padStart(5, '0')}`;
      const thumbnail = job.embedThumbnail && entries.find(name => name === `${sourceStem}.jpg`);
      const subtitle = job.subtitleMode === 'embedded' && subtitles.find(name => name.startsWith(`${sourceStem}.`));
      const result = await this.engines.convert({ id: `download:${job.format}`, input: 'media', output: job.format, engine: 'ffmpeg', family: job.kind === 'Audio' ? 'Audio' : 'Video' }, input, join(dir, `converted-${index}`), options, {
        signal, artwork: thumbnail ? join(dir, thumbnail) : undefined, subtitle: subtitle ? join(dir, subtitle) : undefined,
        onProgress: p => { job.progress = Math.round(80 + (index + p / 100) * 19 / files.length); this.changed(); }
      });
      singlePath = join(staging, `${stem}.${job.format}`);
      await copyFile(result.path, singlePath);
    }
    for (const subtitle of sidecars) {
      const [, number, language, format] = /source-(\d+)\.([^.]+)\.([^.]+)$/i.exec(subtitle)!;
      const name = downloadName(names.get(Number(number)) ?? job.name);
      await copyFile(join(dir, subtitle), join(staging, `${job.playlist ? `${String(Number(number)).padStart(2, '0')} - ` : ''}${name}.${language}.${format}`));
    }
    const name = group ? `${downloadName(job.name)}${job.playlist ? ' playlist' : ''}` : `${downloadName(job.name)}.${job.format}`;
    try { return await publish(group ? staging : singlePath, destination, name, group, signal); }
    catch (error) { throw outputError(error); }
  }
}
