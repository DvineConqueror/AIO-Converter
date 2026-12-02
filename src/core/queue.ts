import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { capability, defaults, lossWarning, targets } from '../shared/capabilities';
import type { BatchSummary, ConversionJob, ConversionOptions, ConversionPreset } from '../shared/types';
import { validateOptions } from '../shared/capabilities';
import { Engines } from './engines';
import { checkOutputFolder, identify, outputError, publish } from './files';
import { Cancelled } from './process';

interface Batch { remaining: number; destination: string; summary: BatchSummary; }
interface PrivateJob { view: ConversionJob; source: string; mtime: number; batch?: Batch; }
export class Queue extends EventEmitter {
  private entries: PrivateJob[] = [];
  private active?: { id: string; controller: AbortController };
  private pumping = false;
  private closing = false;
  private lastBatch?: BatchSummary;
  get batchSummary() { return this.lastBatch; }
  constructor(readonly engines: Engines, readonly destination: () => string) { super(); }
  snapshot() { return structuredClone(this.entries.map(e => e.view)); }
  changed() { this.emit('jobs', { jobs: this.snapshot(), batchSummary: this.lastBatch }); }
  get(id: string) {
    if (typeof id !== 'string') throw new Error('Invalid job ID.');
    const entry = this.entries.find(e => e.view.id === id); if (!entry) throw new Error('File is no longer in the queue.'); return entry;
  }
  async add(paths: unknown) {
    if (!Array.isArray(paths) || paths.length > 500 || paths.some(p => typeof p !== 'string' || p.length > 32767)) throw new Error('Choose up to 500 files at a time.');
    const available = new Set((await this.engines.status()).filter(e => e.available).map(e => e.id));
    const errors: string[] = [];
    for (const path of paths as string[]) {
      try {
        const file = await identify(path);
        const validTargets = targets(file.ext).filter(t => available.has(capability(file.ext, t).engine));
        if (!validTargets.length) throw new Error('Required conversion engine is missing. Reinstall AIO Converter.');
        const target = validTargets.includes('png') ? 'png' : validTargets.includes('mp4') ? 'mp4' : validTargets.includes('mp3') ? 'mp3' : validTargets.includes('pdf') ? 'pdf' : validTargets[0];
        this.entries.push({ source: file.path, mtime: file.mtime, view: { id: randomUUID(), name: basename(path), extension: file.ext, size: file.size, family: capability(file.ext, target).family, targets: validTargets, target, options: { ...defaults }, status: 'ready' } });
      } catch (error) { errors.push(`${basename(path)}: ${(error as Error).message}`); }
    }
    this.changed();
    if (errors.length) throw new Error(`${errors.length} file(s) could not be added:\n${errors.slice(0, 8).join('\n')}`);
    return this.snapshot();
  }
  configure(id: string, target: string, options: unknown) {
    const { view } = this.get(id);
    if (['queued', 'running', 'completed'].includes(view.status)) throw new Error('Only idle files can be configured.');
    if (!view.targets.includes(target)) throw new Error('Target format is not supported for this file.');
    this.setOptions(view, target, validateOptions(options));
    if (['failed', 'cancelled'].includes(view.status)) view.status = 'ready';
    view.message = undefined; this.changed();
  }
  private setOptions(view: ConversionJob, target: string, options: ConversionOptions) {
    view.family = capability(view.extension, target).family;
    view.target = target;
    view.options = options;
  }
  applyPreset(preset: ConversionPreset) {
    const jobs = this.entries.filter(({ view }) => view.status === 'ready' &&
      view.extension === preset.input && view.targets.includes(preset.target));
    const options = validateOptions({ ...preset.options, acknowledgeLoss: false });
    for (const { view } of jobs) this.setOptions(view, preset.target, options);
    if (jobs.length) this.changed();
    return jobs.length;
  }
  start() { this.enqueue('ready'); }
  retryFailed() { this.enqueue('failed'); }
  private enqueue(status: 'ready' | 'failed') {
    if (this.closing) throw new Error('Application is closing.');
    const jobs = this.entries.filter(entry => entry.view.status === status);
    if (!jobs.length) return;
    for (const { view } of jobs) {
      if (lossWarning(view.extension, view.target) && !view.options.acknowledgeLoss) throw new Error(`Review format warning for ${view.name} before converting.`);
    }
    const batch = {
      remaining: jobs.length,
      destination: this.destination(),
      summary: { id: randomUUID(), completed: 0, failed: 0, cancelled: 0 },
    };
    for (const entry of jobs) {
      entry.batch = batch;
      entry.view.status = 'queued';
      entry.view.progress = undefined;
      entry.view.message = undefined;
    }
    this.changed();
    void this.pump();
  }
  cancel(id: string) {
    const entry = this.get(id);
    const { view } = entry;
    if (view.status === 'running') { this.active?.controller.abort(); view.message = 'Cancelling…'; }
    else if (['queued', 'ready'].includes(view.status)) {
      view.status = 'cancelled';
      view.message = undefined;
      this.finish(entry, 'cancelled');
    }
    this.changed();
  }
  retry(id: string) {
    const { view } = this.get(id);
    if (!['cancelled', 'failed'].includes(view.status)) throw new Error('Only failed or cancelled files can be retried.');
    view.status = 'ready'; view.progress = undefined; view.message = undefined; this.changed();
  }
  remove(id: string) {
    const { view } = this.get(id);
    if (['running', 'queued'].includes(view.status)) throw new Error('Cancel this file before removing it.');
    this.entries = this.entries.filter(e => e.view.id !== id); this.changed();
  }
  clearCompleted() { this.entries = this.entries.filter(e => e.view.status !== 'completed'); this.changed(); }
  get busy() { return this.pumping; }
  async close() {
    this.closing = true;
    for (const entry of this.entries) if (entry.view.status === 'queued') entry.view.status = 'cancelled';
    this.active?.controller.abort();
    if (this.pumping) await new Promise<void>(resolve => this.once('idle', resolve));
  }
  private finish(entry: PrivateJob, status: 'completed' | 'failed' | 'cancelled') {
    const batch = entry.batch;
    if (!batch) return;
    entry.batch = undefined;
    batch.summary[status]++;
    if (status === 'completed') batch.summary.destination = batch.destination;
    if (--batch.remaining === 0 && !this.closing) {
      this.lastBatch = batch.summary;
      this.emit('batch', batch.summary);
    }
  }
  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      let entry: PrivateJob | undefined;
      while (!this.closing && (entry = this.entries.find(e => e.view.status === 'queued'))) {
        const { view, source, mtime, batch } = entry;
        const controller = new AbortController(); this.active = { id: view.id, controller };
        view.status = 'running'; view.progress = undefined; view.message = undefined; this.changed();
        let temporary: string | undefined;
        try {
          const current = await identify(source).catch(error => {
            if (error.code === 'ENOENT') throw new Error('The source file is missing. Restore it or remove this entry and add the file again.');
            if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw new Error('Cannot read the source file. Close it in other apps or check its permissions, then retry.');
            throw error;
          });
          if (current.mtime !== mtime || current.size !== view.size) throw new Error('Source file changed after import. Remove it and add it again.');
          await checkOutputFolder(batch!.destination);
          if (controller.signal.aborted) throw new Cancelled();
          temporary = await mkdtemp(join(tmpdir(), 'aio-convert-'));
          const result = await this.engines.convert(capability(view.extension, view.target), source, temporary, view.options, { signal: controller.signal, onProgress: value => { view.progress = Math.round(value); this.changed(); } });
          if (controller.signal.aborted) throw new Cancelled();
          const stem = view.name.replace(/\.(?:tar\.gz|[^.]+)$/i, '');
          const name = result.folder ? `${stem} - ${view.target.toUpperCase()} pages` : `${stem}.${view.target}`;
          view.outputPath = await publish(result.path, batch!.destination, name, result.folder, controller.signal).catch(error => { throw outputError(error); });
          view.status = 'completed'; view.progress = 100;
          this.finish(entry, 'completed');
        } catch (error) {
          const cancelled = controller.signal.aborted || error instanceof Cancelled;
          view.status = cancelled ? 'cancelled' : 'failed';
          const failure = error as NodeJS.ErrnoException;
          const tempDriveFull = ['ENOSPC', 'EDQUOT'].includes(failure.code ?? '') ||
            /no space left on device|not enough space on the disk/i.test(failure.message);
          view.message = cancelled ? undefined : tempDriveFull
            ? 'There is not enough space to build the output. Free up space on the temporary drive and retry.'
            : failure.message.slice(0, 1800);
          this.finish(entry, view.status);
          view.progress = undefined;
        } finally {
          if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => {});
          this.active = undefined; this.changed();
        }
      }
    } finally { this.pumping = false; this.emit('idle'); }
  }
}
