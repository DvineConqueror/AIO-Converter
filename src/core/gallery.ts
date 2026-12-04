import { lstat, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { inspectExtracted } from './files';
import { run } from './process';

const executable = (root: string) => join(root, 'gallery-dl', 'gallery-dl.exe');

export function galleryAvailable(root: string): Promise<boolean> {
  return lstat(executable(root)).then(file => file.isFile(), () => false);
}

export async function downloadGallery(root: string, url: string, staging: string, signal: AbortSignal): Promise<void> {
  await mkdir(staging);
  await run(executable(root), [
    '--config-ignore', '--no-input', '--cache-file', ':memory:', '--no-colors',
    '--no-postprocessors', '-o', 'downloader.ytdl.enabled=false',
    '--windows-filenames', '--directory', staging, '--range', '1-250',
    '--filesize-max', '100M', '--http-timeout', '20', '--retries', '3', '--', url,
  ], { signal }, { cwd: staging });
  const { files } = await inspectExtracted(staging);
  if (!files) throw new Error('No gallery files were returned. Try a public gallery link.');
  if (files > 250) throw new Error('This gallery exceeds the 250-file download limit.');
  if ((await readdir(staging, { recursive: true })).some(name => name.endsWith('.part'))) {
    throw new Error('Some gallery files are incomplete. Retry the gallery download.');
  }
}
