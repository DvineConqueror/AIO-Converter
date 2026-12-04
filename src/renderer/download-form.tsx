import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Button } from '@astryxdesign/core/Button';
import { Theme } from '@astryxdesign/core/theme';
import { defaultThemeSlug, themes } from '../astryx-themes';
import { downloadFormats, embeddedSubtitleContainers, thumbnailContainers, type AppState, type DownloadRequest } from '../shared/types';

type Options = Omit<DownloadRequest, 'url'>;
type Defaults = Options & { concurrency: number };
const storageKey = 'aio.download-options.v1';
const initial: Defaults = { kind: 'Video', format: 'mp4', quality: '1080', concurrency: 1 };
const qualities = ['2160', '1440', '1080', '720', '480', 'best'] as const;
const checks = [
  ['playlist', 'Include playlist items (up to 50)'],
  ['liveFromStart', 'Start live streams from the beginning when available'],
  ['splitChapters', 'Save each chapter separately when available'],
  ['embedMetadata', 'Embed title and source metadata'],
  ['embedThumbnail', 'Embed the thumbnail'],
  ['organizeByHost', 'Organize by website'],
] as const;

function readDefaults(): Defaults {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Defaults | null;
    if (saved && Object.hasOwn(downloadFormats, saved.kind) && (downloadFormats[saved.kind] as readonly string[]).includes(saved.format) && qualities.includes(saved.quality)) {
      return { ...saved, concurrency: [1, 2, 3, 4].includes(saved.concurrency) ? saved.concurrency : 1 };
    }
  } catch { /* Storage is optional in renderer previews. */ }
  return initial;
}

type Props = Pick<AppState, 'downloadAvailable' | 'galleryAvailable' | 'torrentAvailable'> & { theme: AppState['preferences']['theme'] };
let root: Root | undefined;

export function renderDownloadForm(container: HTMLElement, props: Props) {
  root ??= createRoot(container);
  root.render(<DownloadForm {...props} />);
}

function DownloadForm({ theme, downloadAvailable, galleryAvailable, torrentAvailable }: Props) {
  const [settings, setSettings] = useState(readDefaults);
  const [links, setLinks] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const linksField = useRef<HTMLTextAreaElement>(null);
  const gallery = settings.kind === 'Gallery';
  const torrent = settings.kind === 'Torrent';
  const original = gallery || torrent || settings.kind === 'File';
  const enabled = gallery ? galleryAvailable : torrent ? torrentAvailable : settings.kind === 'File' ? Boolean(window.aio) : downloadAvailable;
  const canEmbedSubtitle = !settings.splitChapters && embeddedSubtitleContainers.includes(settings.format);
  const canEmbedThumbnail = thumbnailContainers.includes(settings.format);
  const lines = links.split(/\r?\n/).map(url => url.trim()).filter(Boolean);
  const count = new Set(lines).size;
  const update = <K extends keyof Defaults>(name: K, value: Defaults[K]) => setSettings(current => ({ ...current, [name]: value }));

  async function readLinks(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    setError('');
    setMessage('');
    try {
      if (!/\.txt$/i.test(file.name) || file.size > 205000) throw new Error('Choose a text file smaller than 205 KB.');
      const imported = await file.text();
      const combined = [linksField.current?.value.trim(), imported.replace(/^\uFEFF/, '').trim()].filter(Boolean).join('\n');
      if (combined.length > 205000) throw new Error('The combined list is too long.');
      if (!running.current) setLinks(combined);
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not read the link list.'); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (running.current || !enabled) return;
    setError('');
    setMessage('');
    if (!count || count > 50) { setError('Enter between 1 and 50 different links.'); return; }
    const { concurrency, ...mediaOptions } = settings;
    const choices: Options = original ? { kind: settings.kind, format: 'original', quality: 'best', organizeByHost: settings.organizeByHost } : {
      ...mediaOptions, embedThumbnail: canEmbedThumbnail && settings.embedThumbnail, subtitleMode: canEmbedSubtitle ? settings.subtitleMode : 'sidecar',
      sponsorBlock: settings.kind === 'Video' ? settings.sponsorBlock : undefined,
    };
    running.current = true;
    setBusy(true);
    try {
      await window.aio.downloadMany([...new Set(lines)].map(url => ({ ...choices, url })), concurrency);
      setLinks('');
      setMessage(count === 1 ? '1 link added to the queue.' : `${count} links added to the queue.`);
    } catch (cause) { setError(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : 'Could not queue these links.'); }
    finally { running.current = false; setBusy(false); }
  }

  function saveDefaults() {
    setError('');
    setMessage('');
    try {
      localStorage.setItem(storageKey, JSON.stringify(settings));
      setMessage('Download defaults saved.');
    } catch { setError('Download defaults could not be saved.'); }
  }

  async function importTorrents() {
    if (running.current) return;
    setError('');
    setMessage('');
    running.current = true;
    setBusy(true);
    try {
      const count = await window.aio.importTorrents(settings.organizeByHost ?? false, settings.concurrency);
      if (count) setMessage(count === 1 ? '1 torrent added to the queue.' : `${count} torrents added to the queue.`);
    } catch (cause) { setError(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : 'Could not queue the torrent files.'); }
    finally { running.current = false; setBusy(false); }
  }

  return <Theme theme={themes[defaultThemeSlug]} mode={theme}>
    <form className="link-form" id="download-form" onSubmit={submit}>
      <label htmlFor="media-link">{torrent ? 'Magnet links' : 'Download links'}</label>
      <textarea id="media-link" ref={linksField} rows={3} maxLength={205000} value={links} disabled={busy}
        placeholder={torrent ? 'magnet:?xt=urn:btih:…' : original ? 'https://…' : 'https://www.youtube.com/watch?v=…'} aria-describedby="link-help" spellCheck={false}
        onChange={event => { setLinks(event.target.value); setError(''); setMessage(''); }} />
      <section className="download-input-tools" aria-label="Link list controls">
        <small id="link-help">One link per line. Paste or import up to 50 links.</small>
        <input ref={picker} hidden type="file" accept=".txt,text/plain" onChange={event => void readLinks(event)} />
        <Button label="Import .txt" variant="ghost" isDisabled={busy} onClick={() => picker.current?.click()} />
        {torrent && <Button label="Open torrent files" variant="secondary" isDisabled={busy || !torrentAvailable} onClick={() => void importTorrents()} />}
      </section>
      <fieldset className="download-options" aria-label="Output">
        <label className="field">Save as
          <select id="download-kind" value={settings.kind} onChange={event => {
            const kind = event.target.value as Options['kind'];
            setSettings(current => ({ ...current, kind, format: downloadFormats[kind][0] }));
          }}>
            <option value="Video">Video</option><option value="Audio">Audio only</option><option value="Gallery">Image gallery</option><option value="File">Direct file</option><option value="Torrent">BitTorrent</option>
          </select>
        </label>
        {!original && <label className="field">Format
          <select id="download-format" value={settings.format} onChange={event => update('format', event.target.value)}>
            {downloadFormats[settings.kind].map(format => <option key={format} value={format}>{format.toUpperCase()}</option>)}
          </select>
        </label>}
        {settings.kind === 'Video' && <label className="field" id="download-quality-field">Maximum resolution
          <select value={settings.quality} onChange={event => update('quality', event.target.value as Options['quality'])}>
            {qualities.map(quality => <option key={quality} value={quality}>{quality === 'best' ? 'Best available' : `${quality}p`}</option>)}
          </select>
        </label>}
      </fieldset>
      <details className="download-advanced">
        <summary>Download options</summary>
        <fieldset className="download-checks" aria-label="Download behavior">
          {checks.filter(([key]) => (!original || key === 'organizeByHost') && (key !== 'embedThumbnail' || canEmbedThumbnail)).map(([key, label]) => <label key={key}>
            <input type="checkbox" checked={settings[key] ?? false} onChange={event => update(key, event.target.checked)} /> {torrent && key === 'organizeByHost' ? 'Save in a BitTorrent folder' : label}
          </label>)}
        </fieldset>
        <fieldset className="download-options" aria-label="Files and speed">
          <label className="field">Simultaneous downloads<select value={settings.concurrency} onChange={event => update('concurrency', Number(event.target.value))}>
            {[1, 2, 3, 4].map(value => <option key={value}>{value}</option>)}
          </select></label>
          {!original && <>
          <label className="field">Filename<select value={settings.nameStyle ?? 'title'} onChange={event => update('nameStyle', event.target.value as Options['nameStyle'])}>
            <option value="title">Title</option><option value="title-id">Title and media ID</option><option value="id">Media ID</option>
          </select></label>
          <label className="field">Subtitle language <input type="text" aria-describedby="subtitle-hint" placeholder="en" value={settings.subtitleLanguage ?? ''}
            pattern="[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}" maxLength={30} onChange={event => update('subtitleLanguage', event.target.value || undefined)} />
            <small id="subtitle-hint">Optional language code</small>
          </label>
          <label className="field">Subtitles<select value={canEmbedSubtitle && settings.subtitleMode === 'embedded' ? 'embedded' : settings.subtitleFormat ?? 'srt'} onChange={event => {
            const value = event.target.value;
            setSettings(current => ({ ...current, subtitleMode: value === 'embedded' ? 'embedded' : 'sidecar', subtitleFormat: value === 'embedded' ? 'srt' : value as Options['subtitleFormat'] }));
          }}>
            <option value="srt">SRT file</option><option value="vtt">VTT file</option><option value="ass">ASS file</option>
            {canEmbedSubtitle && <option value="embedded">Embed in video</option>}
          </select></label>
          {settings.kind === 'Video' && <label className="field">SponsorBlock<select value={settings.sponsorBlock ?? 'off'} onChange={event => update('sponsorBlock', event.target.value as Options['sponsorBlock'])}>
            <option value="off">Off</option><option value="mark">Mark sponsor segments</option><option value="remove">Remove sponsor segments</option>
          </select></label>}
          <label className="field">Speed limit (KiB/s) <input type="number" placeholder="Unlimited" min={1} max={1048576} step={1}
            value={settings.maxRateKib ?? ''} onChange={event => update('maxRateKib', event.target.value === '' ? undefined : event.target.valueAsNumber)} /></label>
          </>}
        </fieldset>
        <Button label="Save as defaults" variant="ghost" onClick={event => {
          if (event.currentTarget.form?.reportValidity()) saveDefaults();
        }} />
      </details>
      <section className="download-submit" aria-label="Submit downloads">
        <Button label={count > 1 ? `Queue ${count} links` : 'Queue download'} variant="primary" type="submit" isLoading={busy} isDisabled={!enabled} />
        <small>Use media you have permission to save.</small>
      </section>
      {window.aio && !enabled && <p className="notice error">{gallery ? 'Gallery tools are missing. Reinstall the full app.' : torrent ? 'BitTorrent tools are missing. Reinstall the full app.' : 'Media download tools are missing. Reinstall the full app.'}</p>}
      {!window.aio && <p className="notice">Open the desktop app to start downloads.</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
      <p className="download-feedback" role="status">{message}</p>
    </form>
  </Theme>;
}
