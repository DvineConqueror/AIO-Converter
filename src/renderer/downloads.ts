import type { AppState } from '../shared/types';
import { icon } from './icons';

const esc = (v: unknown) => String(v).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
let formContainer: HTMLElement | undefined;
let previousFormProps = '';

export function renderDownloads(content: Element, state: AppState, action: (work: () => Promise<unknown>) => Promise<void>) {
  if (!content.querySelector('.downloads-workspace')) {
    content.innerHTML = `<section class="workspace downloads-workspace">
      <header class="page-heading"><div><h1>Download media</h1><p>Save video, audio, galleries, and files to your device.</p></div></header>
      <section id="download-entry" aria-label="Add downloads"></section>
      <section class="queue-section" aria-labelledby="downloads-title"><div class="section-heading"><h2 id="downloads-title">Queue</h2><span class="subtle" id="download-count"></span></div><div id="download-list"></div></section>
      </section>`;
    formContainer ??= document.createElement('section');
    content.querySelector('#download-entry')!.append(formContainer);
    content.querySelector('#download-list')!.addEventListener('click', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('[data-download-action]');
      if (button) void action(() => window.aio.downloadAction(button.dataset.id!, button.dataset.downloadAction as 'cancel' | 'retry' | 'remove' | 'reveal'));
    });
  }
  const { downloadAvailable, galleryAvailable, torrentAvailable } = state;
  const theme = state.preferences.theme;
  const formProps = `${theme}:${downloadAvailable}:${galleryAvailable}:${torrentAvailable}`;
  if (formProps !== previousFormProps) {
    previousFormProps = formProps;
    void import('./download-form').then(({ renderDownloadForm }) => {
      if (previousFormProps === formProps && formContainer) renderDownloadForm(formContainer, { theme, downloadAvailable, galleryAvailable, torrentAvailable });
    }).catch(() => {
      previousFormProps = '';
      if (formContainer) formContainer.textContent = 'The download form could not load. Reopen Downloads to retry.';
    });
  }
  content.querySelector('#download-count')!.textContent = `${state.downloads.length} items`;
  const focused = document.activeElement as HTMLElement;
  const focusId = focused?.dataset.id, focusAction = focused?.dataset.downloadAction;
  const focusedSummary = focused?.dataset.downloadSummary;
  const openErrors = new Set([...content.querySelectorAll<HTMLDetailsElement>('[data-download-error][open]')].map(el => el.dataset.downloadError));
  content.querySelector('#download-list')!.innerHTML = state.downloads.length ? state.downloads.map(j => {
    const source = j.kind === 'Torrent' ? (j.url ? 'Magnet link' : 'Torrent file') : new URL(j.url).hostname;
    const format = j.kind === 'Gallery' ? 'Gallery' : j.kind === 'File' ? 'Direct file' : j.kind === 'Torrent' ? 'BitTorrent' : j.format.toUpperCase();
    const active = ['queued', 'running'].includes(j.status);
    const control = (action: string, name: string, glyph: string) => `<button class="icon-button" data-id="${esc(j.id)}" data-download-action="${action}" aria-label="${name} ${esc(j.name)}" title="${name}">${icon(glyph)}</button>`;
    return `<article class="download-row ${j.status}"><div class="file-identity"><span class="file-symbol ${j.kind}">${icon(j.kind === 'Gallery' ? 'image' : j.kind === 'Audio' ? 'audio' : j.kind === 'Torrent' || j.kind === 'File' ? 'folder' : 'video')}</span><div><strong title="${esc(j.name)}">${esc(j.name)}</strong><span title="${esc(j.url)}">${esc(source)}<b>·</b>${esc(format)}${j.kind === 'Video' ? `<b>·</b>${j.quality === 'best' ? 'Best available' : `${j.quality}p max`}` : ''}</span></div></div><div class="file-status"><span class="status-${j.status}">${j.status === 'completed' ? 'Saved' : j.status === 'running' ? esc(j.message || 'Downloading…') : j.status === 'queued' ? 'Waiting' : j.status === 'failed' ? 'Failed' : 'Cancelled'}</span>${j.status === 'running' ? `<progress max="100" ${j.progress === undefined ? '' : `value="${j.progress}"`} aria-label="Download and conversion progress for ${esc(j.name)}"></progress>` : ''}</div><div class="row-actions">${active ? control('cancel', 'Cancel', 'stop') : `${j.status === 'completed' ? control('reveal', 'Show file', 'folder') : control('retry', 'Retry', 'retry')}${control('remove', 'Remove', 'close')}`}</div>${j.status === 'failed' ? `<details class="download-error" data-download-error="${esc(j.id)}" ${openErrors.has(j.id) ? 'open' : ''}><summary data-download-summary="${esc(j.id)}">Download failed · View details</summary><p>${esc(j.message || 'Check your link and try again.')}</p></details>` : ''}</article>`;
  }).join('') : `<div class="empty-queue">${icon('video')}<div><strong>No downloads yet.</strong><span>Add a link to start your queue.</span></div></div>`;
  if (focusId && focusAction) content.querySelector<HTMLElement>(`[data-id="${CSS.escape(focusId)}"][data-download-action="${CSS.escape(focusAction)}"]`)?.focus({ preventScroll: true });
  if (focusedSummary) content.querySelector<HTMLElement>(`[data-download-summary="${CSS.escape(focusedSummary)}"]`)?.focus({ preventScroll: true });
}
