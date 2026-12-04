import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AioAPI, JobEvent, DownloadJob } from '../shared/types';

const api: AioAPI = {
  state: () => ipcRenderer.invoke('aio:state'),
  download: value => ipcRenderer.invoke('aio:download', value),
  downloadMany: (values, concurrency) => ipcRenderer.invoke('aio:download-many', values, concurrency),
  importTorrents: (organizeByHost, concurrency) => ipcRenderer.invoke('aio:import-torrents', organizeByHost, concurrency),
  downloadAction: (id, action) => ipcRenderer.invoke('aio:download-action', id, action),
  onDownloads: callback => {
    const listener = (_event: Electron.IpcRendererEvent, jobs: DownloadJob[]) => callback(jobs);
    ipcRenderer.on('aio:downloads', listener); return () => ipcRenderer.removeListener('aio:downloads', listener);
  },
  importFiles: () => ipcRenderer.invoke('aio:import'),
  importDropped: files => ipcRenderer.invoke('aio:drop', files.map(file => webUtils.getPathForFile(file)).filter(Boolean)),
  capabilities: () => ipcRenderer.invoke('aio:capabilities'),
  chooseDestination: () => ipcRenderer.invoke('aio:destination'),
  preferences: value => ipcRenderer.invoke('aio:preferences', value),
  savePreset: (name, id, options) => ipcRenderer.invoke('aio:save-preset', name, id, options),
  applyPreset: name => ipcRenderer.invoke('aio:apply-preset', name),
  deletePreset: name => ipcRenderer.invoke('aio:delete-preset', name),
  openBatchFolder: id => ipcRenderer.invoke('aio:open-batch-folder', id),
  configure: (id, target, options) => ipcRenderer.invoke('aio:configure', id, target, options),
  start: () => ipcRenderer.invoke('aio:start'), cancel: id => ipcRenderer.invoke('aio:cancel', id),
  retry: id => ipcRenderer.invoke('aio:retry', id), remove: id => ipcRenderer.invoke('aio:remove', id),
  retryFailed: () => ipcRenderer.invoke('aio:retry-failed'),
  clearCompleted: () => ipcRenderer.invoke('aio:clear'), reveal: id => ipcRenderer.invoke('aio:reveal', id),
  onJobs: callback => {
    const listener = (_event: Electron.IpcRendererEvent, event: JobEvent) => callback(event);
    ipcRenderer.on('aio:jobs', listener); return () => ipcRenderer.removeListener('aio:jobs', listener);
  }
};
contextBridge.exposeInMainWorld('aio', api);
