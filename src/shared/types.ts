export type EngineId = 'imagemagick' | 'ffmpeg' | 'libreoffice' | 'poppler' | 'pandoc' | 'sevenzip';
export type Family = 'Images' | 'Audio' | 'Video' | 'Documents' | 'Spreadsheets' | 'Presentations' | 'PDF' | 'Ebooks' | 'Archives';
export interface ConversionCapability { id: string; input: string; output: string; family: Family; engine: EngineId; }
export interface ConversionOptions { quality: number; width?: number; height?: number; preset: 'balanced' | 'small' | 'quality'; bitrate: number; acknowledgeLoss: boolean; }
export interface ConversionPreset {
  name: string;
  input: string;
  target: string;
  options: Omit<ConversionOptions, 'acknowledgeLoss'>;
}
export interface BatchSummary { id: string; completed: number; failed: number; cancelled: number; destination?: string; }
export const batchCounts = ({ completed, failed, cancelled }: BatchSummary) => `${completed} completed, ${failed} failed, ${cancelled} cancelled`;
export type JobStatus = 'ready' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export interface ConversionJob { id: string; name: string; extension: string; size: number; family: Family; targets: string[]; target: string; options: ConversionOptions; status: JobStatus; progress?: number; message?: string; outputPath?: string; }
export interface JobEvent { jobs: ConversionJob[]; batchSummary?: BatchSummary; }
export const downloadFormats = { Video: ['mp4', 'mkv', 'webm', 'mov'], Audio: ['mp3', 'm4a', 'wav', 'flac', 'opus', 'ogg'], Gallery: ['original'], File: ['original'], Torrent: ['original'] } as const;
export const embeddedSubtitleContainers = ['mp4', 'mov', 'mkv', 'webm'];
export const thumbnailContainers = ['mp4', 'mov', 'm4a', 'mp3', 'flac'];
export interface DownloadRequest {
  url: string;
  kind: keyof typeof downloadFormats;
  format: string;
  quality: 'best' | '2160' | '1440' | '1080' | '720' | '480';
  playlist?: boolean;
  liveFromStart?: boolean;
  organizeByHost?: boolean;
  embedMetadata?: boolean;
  embedThumbnail?: boolean;
  splitChapters?: boolean;
  sponsorBlock?: 'off' | 'mark' | 'remove';
  subtitleLanguage?: string;
  subtitleFormat?: 'srt' | 'vtt' | 'ass';
  subtitleMode?: 'sidecar' | 'embedded';
  maxRateKib?: number;
  nameStyle?: 'title' | 'title-id' | 'id';
}
export interface DownloadJob extends DownloadRequest { id: string; name: string; status: JobStatus; progress?: number; message?: string; outputPath?: string; }
export interface Preferences { destination: string; theme: 'system' | 'light' | 'dark'; presets: ConversionPreset[]; notifyOnCompletion: boolean; }
export interface EngineStatus { id: EngineId; available: boolean; }
export interface AppState { version: string; batchSummary?: BatchSummary; notificationsAvailable: boolean; jobs: ConversionJob[]; downloads: DownloadJob[]; downloadAvailable: boolean; galleryAvailable?: boolean; torrentAvailable?: boolean; preferences: Preferences; engines: EngineStatus[]; }
export interface AioAPI {
  state(): Promise<AppState>;
  download(request: DownloadRequest): Promise<void>;
  downloadMany(requests: DownloadRequest[], concurrency?: number): Promise<void>;
  importTorrents(organizeByHost: boolean, concurrency: number): Promise<number>;
  downloadAction(id: string, action: 'cancel' | 'retry' | 'remove' | 'reveal'): Promise<void>;
  onDownloads(callback: (jobs: DownloadJob[]) => void): () => void;
  importFiles(): Promise<ConversionJob[]>;
  importDropped(files: File[]): Promise<ConversionJob[]>;
  capabilities(): Promise<ConversionCapability[]>;
  chooseDestination(): Promise<string | null>;
  preferences(value: Partial<Pick<Preferences, 'theme' | 'notifyOnCompletion'>>): Promise<Preferences>;
  savePreset(name: string, jobId: string, options: ConversionOptions): Promise<Preferences>;
  applyPreset(name: string): Promise<number>;
  deletePreset(name: string): Promise<Preferences>;
  openBatchFolder(batchId: string): Promise<void>;
  configure(id: string, target: string, options: ConversionOptions): Promise<void>;
  start(): Promise<void>;
  cancel(id: string): Promise<void>;
  retry(id: string): Promise<void>;
  retryFailed(): Promise<void>;
  remove(id: string): Promise<void>;
  clearCompleted(): Promise<void>;
  reveal(id: string): Promise<void>;
  onJobs(callback: (event: JobEvent) => void): () => void;
}
declare global { interface Window { aio: AioAPI; } }
