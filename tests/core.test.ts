import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { capability, capabilities, defaults, extension, validateOptions, validatePreset } from '../src/shared/capabilities';
import { identify, publish, safeEntry, inspectExtracted } from '../src/core/files';
import { Engines } from '../src/core/engines';
import { Queue } from '../src/core/queue';
import { Cancelled, run, type RunContext } from '../src/core/process';
import type { ConversionCapability, ConversionOptions } from '../src/shared/types';

test('capabilities are unique, directional, and exclusions stay excluded', () => {
  assert.equal(new Set(capabilities.map(c => c.id)).size, capabilities.length);
  assert.equal(extension('PHOTO.JPEG'), 'jpg'); assert.equal(extension('backup.TAR.GZ'), 'tar.gz'); assert.equal(extension('backup.tgz'), 'tar.gz');
  assert.equal(capability('pdf', 'txt').engine, 'poppler'); assert.equal(capability('docx', 'epub').engine, 'pandoc');
  assert.throws(() => capability('pdf', 'docx')); assert.throws(() => capability('zip', 'rar'));
});
test('options reject unknown shapes and dangerous dimensions', () => {
  for (const bad of [null, {}, { ...defaults, quality: NaN }, { ...defaults, width: -1 }, { ...defaults, height: 1.5 }, { ...defaults, bitrate: 999 }, { ...defaults, acknowledgeLoss: 'yes' }]) assert.throws(() => validateOptions(bad));
  assert.equal(validateOptions({ ...defaults, width: 1200 }).width, 1200);
});
test('archive paths reject traversal, streams and Windows device names', () => {
  for (const path of ['../x', 'a/../../x', 'C:\\secret', '\\\\server\\x', '/etc/x', 'a:b', 'NUL.txt', 'a/CON', 'x. /a', 'a\nPath = x', 'folder./x']) assert.throws(() => safeEntry(path), path);
  for (const path of ['readme.txt', 'photos/a.png', 'a\\b.txt', '日本語/file.txt']) safeEntry(path);
});
test('publication preserves existing files and input contents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const input = join(dir, 'input.txt'); await writeFile(input, 'original');
    const dest = join(dir, 'output'); await mkdir(dest); await writeFile(join(dest, 'input.txt'), 'existing');
    const result = await publish(input, dest, 'input.txt', false);
    assert.equal(await readFile(result, 'utf8'), 'original'); assert.match(result, /input \(1\)\.txt$/);
    assert.equal(await readFile(join(dest, 'input.txt'), 'utf8'), 'existing'); assert.equal(await readFile(input, 'utf8'), 'original');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('cancellation during publication removes staging and leaves no completed output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const input = join(dir, 'input.txt'); await writeFile(input, Buffer.alloc(1024 * 1024, 65));
    const destination = join(dir, 'output'); const controller = new AbortController();
    const publishing = publish(input, destination, 'result.txt', false, controller.signal);
    const rejected = assert.rejects(publishing, Cancelled); controller.abort(); await rejected;
    assert.deepEqual(await readdir(destination), []); assert.equal((await readFile(input)).length, 1024 * 1024);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('file identification rejects corrupt and executable masquerades', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const file = join(dir, 'fake.png'); await writeFile(file, 'MZpretend'); await assert.rejects(identify(file), /match/);
    await writeFile(file, ''); await assert.rejects(identify(file), /empty/);
    await writeFile(join(dir, 'file.unknown'), 'text'); await assert.rejects(identify(join(dir, 'file.unknown')), /Unsupported/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
class StubEngines extends Engines {
  constructor(readonly behavior: 'fail-first' | 'wait') { super(''); }
  count = 0;
  override async status(): ReturnType<Engines['status']> { return [{ id: 'libreoffice', available: true }]; }
  override async convert(_c: ConversionCapability, _input: string, dir: string, _options: ConversionOptions, context: RunContext) {
    this.count++;
    if (this.behavior === 'wait') await new Promise<void>((_resolve, reject) => context.signal.addEventListener('abort', () => reject(new Cancelled()), { once: true }));
    if (this.behavior === 'fail-first' && this.count === 1) throw new Error('test engine failure');
    const path = join(dir, 'result.pdf'); await writeFile(path, '%PDF-converted'); return { path, folder: false };
  }
}
test('queued conversions keep their folder and batch retry runs only failed files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const paths = ['one.txt', 'two.txt', 'ready.txt', 'cancelled.txt'].map(name => join(dir, name));
    for (const path of paths) await writeFile(path, 'original text');
    const original = join(dir, 'original');
    const next = join(dir, 'next');
    let destination = original;
    const engine = new StubEngines('fail-first');
    const queue = new Queue(engine, () => destination);
    await queue.add(paths.slice(0, 2));

    const firstBatch = new Promise<void>(resolve => queue.once('idle', resolve));
    queue.start();
    destination = next;
    await firstBatch;
    assert.deepEqual(queue.snapshot().map(job => job.status), ['failed', 'completed']);
    assert.equal(queue.snapshot()[1].outputPath, join(original, 'two.pdf'));
    assert.equal(await readFile(paths[0], 'utf8'), 'original text');

    await queue.add(paths.slice(2));
    const [failed, , , cancelled] = queue.snapshot();
    queue.cancel(cancelled.id);
    const retry = new Promise<void>(resolve => queue.once('idle', resolve));
    queue.retryFailed();
    queue.retryFailed();
    await retry;
    assert.deepEqual(queue.snapshot().map(job => job.status), ['completed', 'completed', 'ready', 'cancelled']);
    assert.equal(queue.snapshot()[0].id, failed.id);
    assert.equal(queue.snapshot()[0].outputPath, join(next, 'one.pdf'));
    assert.equal(engine.count, 3);

    queue.retry(cancelled.id);
    assert.equal(queue.snapshot()[3].status, 'ready');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('cancellation cleans temporary output and does not publish result', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const input = join(dir, 'one.txt'); await writeFile(input, 'original'); const engine = new StubEngines('wait');
    const q = new Queue(engine, () => join(dir, 'out')); await q.add([input]);
    q.configure(q.snapshot()[0].id, 'pdf', defaults);
    const started = new Promise<void>(resolve => { q.on('jobs', () => { if (engine.count) resolve(); }); });
    q.start();
    for (let n = 0; n < 100 && !engine.count; n++) await new Promise(resolve => setTimeout(resolve, 5));
    const idle = new Promise<void>(resolve => q.once('idle', resolve)); q.cancel(q.snapshot()[0].id); await idle;
    assert.equal(q.snapshot()[0].status, 'cancelled'); assert.equal(q.snapshot()[0].outputPath, undefined);
    assert.deepEqual(await readdir(join(dir, 'out')), []); assert.equal(await readFile(input, 'utf8'), 'original'); void started;
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('Unicode and long paths publish without changing sources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const nested = join(dir, ...Array(5).fill('long-folder-name-for-conversion-testing'));
    await mkdir(nested, { recursive: true });
    const input = join(nested, '日本語 résumé.txt'); await writeFile(input, 'original');
    const result = await publish(input, join(nested, 'converted'), '日本語 résumé.txt', false);
    assert.equal(await readFile(result, 'utf8'), 'original'); assert.equal(await readFile(input, 'utf8'), 'original');
    await assert.rejects(publish(input, input, 'result.txt', false));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('queue rejects changed sources and invalid renderer requests', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const input = join(dir, 'one.txt'); await writeFile(input, 'original'); const engine = new StubEngines('fail-first');
    const q = new Queue(engine, () => join(dir, 'out'));
    await assert.rejects(q.add(['x', null])); await q.add([input]);
    const id = q.snapshot()[0].id;
    assert.throws(() => q.configure(id, 'exe', defaults)); assert.throws(() => q.configure(id, 'pdf', {})); assert.throws(() => q.cancel('unknown'));
    await writeFile(input, 'changed after import');
    const idle = new Promise<void>(resolve => q.once('idle', resolve)); q.start(); await idle;
    assert.equal(q.snapshot()[0].status, 'failed'); assert.match(q.snapshot()[0].message!, /changed/); assert.equal(engine.count, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('remote resources and SVG active content are blocked before engines launch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const engine = new Engines('nonexistent-engine-directory'); const context = { signal: new AbortController().signal };
    const svg = join(dir, 'remote.svg'); await writeFile(svg, '<svg><image href="https://example.com/x.png"/></svg>');
    await assert.rejects(engine.convert(capability('svg', 'png'), svg, join(dir, 'svg'), defaults, context), /external resources/);
    const markdown = join(dir, 'remote.md'); await writeFile(markdown, '![image](https://example.com/x.png)');
    await assert.rejects(engine.convert(capability('md', 'html'), markdown, join(dir, 'md'), defaults, context), /remote resources/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('extraction expansion budget stops at the file limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try { await writeFile(join(dir, 'entry.txt'), 'data'); await assert.rejects(inspectExtracted(dir, { bytes: 0, files: 100000 }), /expansion limit/); }
  finally { await rm(dir, { recursive: true, force: true }); }
});
test('Office profiles disable macros and use each applications never-update value', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const engine = new Engines('nonexistent-engine-directory');
    await assert.rejects(engine.convert(capability('txt', 'pdf'), join(dir, 'input.txt'), dir, defaults, { signal: new AbortController().signal }));
    const profile = await readFile(join(dir, 'office-profile/user/registrymodifications.xcu'), 'utf8');
    assert.match(profile, /DisableMacrosExecution[^<]*[^]*?<value>true<\/value>/);
    assert.match(profile, /Office.Writer\/Content\/Update[^]*?<value>2<\/value>/);
    assert.match(profile, /Office.Calc\/Content\/Update[^]*?<value>1<\/value>/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('cancelling a native command terminates its owned child process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  const controller = new AbortController(); const marker = join(dir, 'child.txt');
  try {
    const script = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});fs.writeFileSync(process.argv[1],String(child.pid));setInterval(()=>{},1000);`;
    const result = run(process.execPath, ['-e', script, marker], { signal: controller.signal });
    const rejected = assert.rejects(result, Cancelled);
    let child = 0;
    for (let n = 0; n < 100 && !child; n++) { child = await readFile(marker, 'utf8').then(Number, () => 0); if (!child) await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.ok(child, 'Child process started'); controller.abort(); await rejected;
    assert.throws(() => process.kill(child, 0), 'Child no longer running');
  } finally { controller.abort(); await rm(dir, { recursive: true, force: true }); }
});

test('an unusable output folder fails before the engine and completes the batch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const input = join(dir, 'one.txt');
    await writeFile(input, 'original');
    const engine = new StubEngines('fail-first');
    const queue = new Queue(engine, () => input);
    await queue.add([input]);
    const idle = new Promise<void>(resolve => queue.once('idle', resolve));
    queue.start();
    await idle;
    assert.equal(engine.count, 0);
    assert.match(queue.snapshot()[0].message!, /choose another output folder/i);
    assert.equal(queue.batchSummary?.failed, 1);
    assert.equal(queue.batchSummary?.destination, undefined);
    assert.equal(await readFile(input, 'utf8'), 'original');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('overlapping batches count cancelled jobs and keep their own summaries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const paths = ['failed.txt', 'cancelled.txt', 'completed.txt'].map(name => join(dir, name));
    for (const path of paths) await writeFile(path, 'original');
    const output = join(dir, 'out');
    const queue = new Queue(new StubEngines('fail-first'), () => output);
    await queue.add(paths.slice(0, 2));
    const reports: unknown[] = [];
    const finished = new Promise<void>(resolve => {
      queue.on('batch', ({ id, ...report }) => {
        reports.push(report);
        if (reports.length === 2) resolve();
      });
    });
    queue.start();
    const cancelled = queue.snapshot()[1];
    queue.cancel(cancelled.id);
    queue.remove(cancelled.id);
    await queue.add(paths.slice(2));
    queue.start();
    await finished;
    assert.deepEqual(reports, [
      { completed: 0, failed: 1, cancelled: 1 },
      { completed: 1, failed: 0, cancelled: 0, destination: output }
    ]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('preset validation drops old acknowledgments and rejects invalid saved data', () => {
  const preset = { name: '  Small JPEG  ', input: 'png', target: 'jpg', options: { ...defaults, acknowledgeLoss: true } };
  const result = validatePreset(preset);
  assert.equal(result.name, 'Small JPEG');
  assert.equal('acknowledgeLoss' in result.options, false);
  assert.throws(() => validatePreset({ ...preset, target: 'invalid' }));
  assert.throws(() => validatePreset({ ...preset, name: '   ' }));
  assert.throws(() => validatePreset({ ...preset, options: { ...defaults, width: -1 } }));
});

test('a saved preset applies to compatible ready files and requires fresh loss review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aio-test-'));
  try {
    const paths = ['alpha.png', 'beta.png', 'skip.bmp', 'cancelled.png'].map(name => join(dir, name));
    for (const path of paths) {
      const header = path.endsWith('.bmp') ? '424d' : '89504e470d0a1a0a';
      await writeFile(path, Buffer.from(header, 'hex'));
    }
    const engine = new StubEngines('fail-first');
    engine.status = async () => [{ id: 'imagemagick', available: true }];
    const queue = new Queue(engine, () => join(dir, 'out'));
    await queue.add(paths);
    const [first, , , cancelled] = queue.snapshot();
    queue.configure(first.id, 'jpg', { ...defaults, acknowledgeLoss: true });
    queue.cancel(cancelled.id);
    assert.equal(queue.applyPreset({ name: 'Small JPEG', input: 'png', target: 'jpg', options: { ...defaults, quality: 75, width: 800 } }), 2);
    const jobs = queue.snapshot();
    assert.deepEqual(jobs.slice(0, 2).map(job => [job.target, job.options.quality, job.options.width, job.options.acknowledgeLoss]), [
      ['jpg', 75, 800, false], ['jpg', 75, 800, false]
    ]);
    assert.equal(jobs[2].target, 'png');
    assert.equal(jobs[3].status, 'cancelled');
    assert.throws(() => queue.start(), /Review format warning/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
