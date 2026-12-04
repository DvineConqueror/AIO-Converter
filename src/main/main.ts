import { app, BrowserWindow, dialog, ipcMain, shell, session, Notification } from 'electron';
import { join, resolve } from 'node:path';
import { readFile, writeFile, mkdir, rename, unlink, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Queue } from '../core/queue';
import { Engines } from '../core/engines';
import { Downloads } from '../core/downloads';
import { capabilities, validatePreset } from '../shared/capabilities';
import { batchCounts, type BatchSummary, type Preferences } from '../shared/types';

let window: BrowserWindow | undefined;
let queue: Queue;
let downloads: Downloads;
let quitting = false;
let confirmingQuit = false;
let preferences: Preferences;
let preferenceWrites = Promise.resolve();
let completionNotification: Notification | undefined;
const devURL = !app.isPackaged ? process.env.AIO_DEV_URL : undefined;
if (devURL && devURL !== 'http://127.0.0.1:5173') throw new Error('Unexpected development origin.');
app.setAppUserModelId('org.aioconverter.desktop');
app.commandLine.appendSwitch('disable-background-networking');
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus(); } });

function updatePreferences(update: (current: Preferences) => Preferences) {
  const write = preferenceWrites.then(async () => {
    const next = update(preferences);
    const dir = app.getPath('userData');
    await mkdir(dir, { recursive: true });
    const temp = join(dir, `preferences-${randomUUID()}.tmp`);
    try {
      await writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx' });
      await rename(temp, join(dir, 'preferences.json'));
      preferences = next;
      return next;
    } finally { await unlink(temp).catch(() => {}); }
  });
  preferenceWrites = write.then(() => {}, () => {});
  return write;
}

function notifyBatch(summary: BatchSummary) {
  if (!preferences.notifyOnCompletion || !window?.isMinimized() || !Notification.isSupported()) return;
  try {
    completionNotification = new Notification({ title: 'Conversion batch finished', body: batchCounts(summary) });
    completionNotification.on('click', () => { window?.restore(); window?.focus(); });
    completionNotification.show();
  } catch (error) {
    console.warn('Could not show the Windows batch notification.', error);
  }
}
function register(channel: string, handler: (...args: any[]) => any) {
  ipcMain.handle(`aio:${channel}`, (event, ...args) => {
    const expectedURL = devURL ?? pathToFileURL(join(__dirname, '../dist/index.html')).href;
    if (!window || event.sender !== window.webContents || !event.senderFrame || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url.split('#')[0] !== expectedURL) throw new Error('Untrusted application frame.');
    return handler(...args);
  });
}
app.whenReady().then(async () => {
  preferences = { destination: join(app.getPath('documents'), 'AIO Converter'), theme: 'system', presets: [], notifyOnCompletion: false };
  try {
    const saved = JSON.parse(await readFile(join(app.getPath('userData'), 'preferences.json'), 'utf8'));
    if (['system', 'light', 'dark'].includes(saved.theme)) preferences.theme = saved.theme;
    if (typeof saved.destination === 'string' && resolve(saved.destination) === saved.destination) preferences.destination = saved.destination;
    preferences.notifyOnCompletion = saved.notifyOnCompletion === true;
    if (Array.isArray(saved.presets)) {
      const names = new Set<string>();
      for (const item of saved.presets.slice(0, 50)) {
        try {
          const preset = validatePreset(item);
          const name = preset.name.toLowerCase();
          if (names.has(name)) continue;
          names.add(name);
          preferences.presets.push(preset);
        } catch {}
      }
    }
  } catch {}
  const engines = new Engines(app.isPackaged ? join(process.resourcesPath, 'engines') : resolve('vendor'));
  queue = new Queue(engines, () => preferences.destination);
  downloads = new Downloads(engines, () => preferences.destination);
  register('state', async () => {
    const [downloadAvailable, galleryAvailable, torrentAvailable, engineStatus] = await Promise.all([downloads.available(), downloads.galleryAvailable(), downloads.torrentAvailable(), engines.status()]);
    return {
      version: app.getVersion(), jobs: queue.snapshot(), batchSummary: queue.batchSummary, downloads: downloads.snapshot(),
      downloadAvailable, galleryAvailable, torrentAvailable, preferences, engines: engineStatus, notificationsAvailable: Notification.isSupported(),
    };
  });
  register('download', value => downloads.add(value));
  register('download-many', (values, concurrency) => downloads.addMany(values, concurrency));
  register('import-torrents', async (organizeByHost, concurrency) => {
    const result = await dialog.showOpenDialog(window!, { title: 'Choose torrent files', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Torrent files', extensions: ['torrent'] }] });
    if (result.canceled) return 0;
    await downloads.addTorrentFiles(result.filePaths, organizeByHost, concurrency);
    return result.filePaths.length;
  });
  register('download-action', (id, action) => {
    if (!['cancel', 'retry', 'remove', 'reveal'].includes(action)) throw new Error('Invalid download action.');
    if (action === 'reveal') {
      const job = downloads.get(id);
      if (job.status !== 'completed' || !job.outputPath) throw new Error('No completed download.');
      shell.showItemInFolder(job.outputPath);
    } else if (action === 'cancel') downloads.cancel(id);
    else if (action === 'retry') downloads.retry(id);
    else downloads.remove(id);
  });
  downloads.on('jobs', jobs => { if (window && !window.isDestroyed()) window.webContents.send('aio:downloads', jobs); });
  register('capabilities', () => capabilities);
  register('import', async () => {
    const result = await dialog.showOpenDialog(window!, { title: 'Choose files to convert', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Convertible files', extensions: [...new Set(capabilities.map(c => c.input).filter(e => !e.includes('.'))), 'jpeg', 'tif', 'aif', 'htm', 'tgz', 'gz', 'heif', 'mpeg'] }, { name: 'All files', extensions: ['*'] }] });
    return result.canceled ? queue.snapshot() : queue.add(result.filePaths);
  });
  register('drop', (paths: unknown) => queue.add(paths));
  register('destination', async () => {
    const result = await dialog.showOpenDialog(window!, { title: 'Save converted files to', defaultPath: preferences.destination, properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled) return null;
    return (await updatePreferences(current => ({ ...current, destination: result.filePaths[0] }))).destination;
  });
  register('preferences', async (value: unknown) => {
    if (!value || typeof value !== 'object') throw new Error('Invalid preferences.');
    const { theme, notifyOnCompletion } = value as Partial<Preferences>;
    const keys = Object.keys(value);
    if (!keys.length || keys.some(k => !['theme', 'notifyOnCompletion'].includes(k)) ||
        (keys.includes('theme') && !['system', 'light', 'dark'].includes(theme ?? '')) ||
        (keys.includes('notifyOnCompletion') && typeof notifyOnCompletion !== 'boolean')) throw new Error('Invalid preferences.');
    return updatePreferences(current => ({
      ...current, theme: theme ?? current.theme, notifyOnCompletion: notifyOnCompletion ?? current.notifyOnCompletion,
    }));
  });
  register('save-preset', (name, jobId, options) => {
    const { view } = queue.get(jobId);
    if (!['ready', 'failed', 'cancelled'].includes(view.status)) throw new Error('Choose an idle file to save a preset.');
    const preset = validatePreset({ name, input: view.extension, target: view.target, options });
    return updatePreferences(current => {
      if (current.presets.some(item => item.name.toLowerCase() === preset.name.toLowerCase())) {
        throw new Error('A preset with this name already exists.');
      }
      if (current.presets.length >= 50) throw new Error('Delete a preset before saving another. You can save up to 50.');
      return { ...current, presets: [...current.presets, preset] };
    });
  });
  register('apply-preset', name => {
    const preset = preferences.presets.find(item => item.name === name);
    if (!preset) throw new Error('This preset is no longer available.');
    return queue.applyPreset(preset);
  });
  register('delete-preset', name => updatePreferences(current => {
    if (!current.presets.some(item => item.name === name)) throw new Error('This preset is no longer available.');
    return { ...current, presets: current.presets.filter(item => item.name !== name) };
  }));
  register('open-batch-folder', async id => {
    const summary = queue.batchSummary;
    if (!summary?.destination || summary.id !== id) throw new Error('This batch has no available output folder.');
    const info = await stat(summary.destination).catch(() => undefined);
    if (!info?.isDirectory() || await shell.openPath(summary.destination)) {
      throw new Error('Could not open the output folder. Check that the drive is still connected.');
    }
  });
  register('configure', (id, target, options) => queue.configure(id, target, options));
  register('start', () => queue.start()); register('cancel', id => queue.cancel(id)); register('retry', id => queue.retry(id));
  register('retry-failed', () => queue.retryFailed());
  register('remove', id => queue.remove(id)); register('clear', () => queue.clearCompleted());
  register('reveal', id => { const { view } = queue.get(id); if (view.status !== 'completed' || !view.outputPath) throw new Error('No completed output for this file.'); shell.showItemInFolder(view.outputPath); });
  queue.on('batch', notifyBatch);
  queue.on('jobs', event => { if (window && !window.isDestroyed()) window.webContents.send('aio:jobs', event); });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const url = new URL(details.url);
    const allowed = url.protocol === 'file:' || url.protocol === 'data:' || url.protocol === 'blob:' || (devURL && ['http:', 'ws:'].includes(url.protocol) && url.host === '127.0.0.1:5173');
    callback({ cancel: !allowed });
  });
  window = new BrowserWindow({ width: 1180, height: 820, minWidth: 500, minHeight: 520, title: 'AIO Converter', backgroundColor: '#f5f6f8', autoHideMenuBar: true, show: false, webPreferences: { preload: join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('close', event => { if (!quitting && (queue.busy || downloads.busy)) { event.preventDefault(); void confirmQuit(); } });
  window.once('ready-to-show', () => window?.show());
  if (devURL) await window.loadURL(devURL); else await window.loadFile(join(__dirname, '../dist/index.html'));
}).catch(error => { dialog.showErrorBox('AIO Converter could not start', String(error)); app.exit(1); });

app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (quitting || !(queue?.busy || downloads?.busy)) return;
  event.preventDefault();
  void confirmQuit();
});
async function confirmQuit() {
  if (confirmingQuit) return;
  confirmingQuit = true;
  try {
    const answer = await dialog.showMessageBox({ type: 'question', title: 'Work in progress', message: 'Cancel remaining conversions and downloads, then quit?', detail: 'Your original files are preserved. Incomplete outputs will be removed.', buttons: ['Keep working', 'Cancel and quit'], defaultId: 0, cancelId: 0 });
    if (answer.response === 1) { await Promise.all([queue.close(), downloads.close()]); quitting = true; app.quit(); }
  } finally { confirmingQuit = false; }
}
