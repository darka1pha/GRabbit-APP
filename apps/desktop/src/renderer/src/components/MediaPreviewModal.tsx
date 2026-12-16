import { useEffect, useState } from 'react';
import { ExternalLink, Film, Music, X } from 'lucide-react';
import type { DownloadItem } from '../../../shared/types';
import { useI18n } from '../i18n';

const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.opus', '.flac', '.aac']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.webm', '.mkv', '.mov']);

function fileExtension(nameOrPath?: string): string {
  if (!nameOrPath) return '';
  const dot = nameOrPath.lastIndexOf('.');
  return dot >= 0 ? nameOrPath.slice(dot).toLowerCase() : '';
}

export function isPreviewableMedia(item: DownloadItem): boolean {
  if (item.status !== 'completed' || !item.filePath) return false;
  if (item.kind === 'torrent' && (item.torrent?.files?.filter((f) => f.selected).length ?? 0) > 1) {
    return false;
  }
  const ext = fileExtension(item.filePath) || fileExtension(item.fileName);
  return AUDIO_EXTENSIONS.has(ext) || VIDEO_EXTENSIONS.has(ext);
}

export function isAudioPreview(item: DownloadItem): boolean {
  const ext = fileExtension(item.filePath) || fileExtension(item.fileName);
  if (AUDIO_EXTENSIONS.has(ext)) return true;
  if (VIDEO_EXTENSIONS.has(ext)) return false;
  return item.category === 'music' || item.media?.format === 'audio';
}

export function previewUrlForItem(itemId: string): string {
  return `grabbit-media://item/${encodeURIComponent(itemId)}`;
}

interface MediaPreviewModalProps {
  item: DownloadItem;
  onOpenExternal?: () => void;
  onClose: () => void;
}

export function MediaPreviewModal({ item, onOpenExternal, onClose }: MediaPreviewModalProps) {
  const { t, language } = useI18n();
  const [loadError, setLoadError] = useState(false);
  const audioOnly = isAudioPreview(item);
  const src = previewUrlForItem(item.id);
  const title = item.media?.title || item.fileName;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="media-preview-title"
      onClick={onClose}
    >
      <div
        className={`modal ${audioOnly ? 'sm' : 'lg'}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          {audioOnly ? <Music size={18} color="var(--accent)" /> : <Film size={18} color="var(--accent)" />}
          <h2 id="media-preview-title" className="ellipsis" title={title}>
            {title}
          </h2>
          <button
            type="button"
            className="btn ghost sm icon"
            onClick={onClose}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {loadError ? (
            <div className="banner error">
              <div className="grow">
                {language === 'fa'
                  ? 'پخش داخلی این فرمت پشتیبانی نمی‌شود. می‌توانید آن را در پخش‌کننده سیستم باز کنید.'
                  : 'This file format cannot be played inline. You can open it in your system player instead.'}
              </div>
            </div>
          ) : audioOnly ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '8px 0' }}>
              {item.media?.thumbnailUrl && (
                <img
                  src={item.media.thumbnailUrl}
                  alt={title}
                  style={{
                    width: 140,
                    height: 140,
                    objectFit: 'cover',
                    borderRadius: 12,
                    margin: '0 auto',
                    boxShadow: '0 6px 18px rgba(0, 0, 0, 0.2)',
                  }}
                />
              )}
              {item.media?.author && (
                <div className="small muted" style={{ textAlign: 'center' }}>
                  {item.media.author}
                </div>
              )}
              <audio
                controls
                autoPlay
                src={src}
                style={{ width: '100%' }}
                onError={() => setLoadError(true)}
              />
            </div>
          ) : (
            <video
              controls
              autoPlay
              src={src}
              style={{
                width: '100%',
                maxHeight: '62vh',
                borderRadius: 10,
                background: '#000',
                display: 'block',
              }}
              onError={() => setLoadError(true)}
            />
          )}
        </div>

        <div className="modal-foot">
          {onOpenExternal && (
            <button type="button" className="btn" onClick={onOpenExternal}>
              <ExternalLink size={14} /> {t('dl.open')}
            </button>
          )}
          <button type="button" className="btn primary" onClick={onClose}>
            {t('common.close')}
          </button>
        </div>
      </div>
    </div>
  );
}
