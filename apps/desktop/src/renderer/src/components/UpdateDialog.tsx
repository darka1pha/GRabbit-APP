import { Fragment, type ReactNode } from 'react';
import { ArrowUpCircle, Download, ExternalLink, LoaderCircle, RotateCw, Sparkles } from 'lucide-react';
import type { UpdateStatusInfo } from '../../../shared/types';
import { useI18n } from '../i18n';
import { api } from '../state';
import { Modal } from './ui';

function renderInline(text: string): ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      return (
        <code key={idx} className="update-notes-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

function ReleaseNotesBody({ notes, fallback }: { notes?: string; fallback: string }) {
  const raw = (notes || '').trim();
  if (!raw) {
    return <p className="muted small" style={{ margin: 0 }}>{fallback}</p>;
  }

  const lines = raw.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let listItems: string[] = [];

  const flushList = () => {
    if (listItems.length === 0) return;
    const key = `ul-${blocks.length}`;
    blocks.push(
      <ul key={key} className="update-notes-list">
        {listItems.map((item, i) => (
          <li key={i}>{renderInline(item)}</li>
        ))}
      </ul>
    );
    listItems = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushList();
      blocks.push(
        <h4 key={`h-${blocks.length}`} className="update-notes-heading">
          {renderInline(headingMatch[1])}
        </h4>
      );
      continue;
    }
    const bulletMatch = /^[-*•]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      listItems.push(bulletMatch[1]);
      continue;
    }
    flushList();
    blocks.push(
      <p key={`p-${blocks.length}`} className="update-notes-para">
        {renderInline(line)}
      </p>
    );
  }
  flushList();

  return <div className="update-notes-body">{blocks}</div>;
}

export function UpdateDialog({
  status,
  currentVersion,
  onClose,
}: {
  status: UpdateStatusInfo;
  currentVersion?: string;
  onClose(): void;
}) {
  const { t, language } = useI18n();
  const nextVersion = status.version?.replace(/^v/i, '');
  const curVersion = currentVersion?.replace(/^v/i, '');
  const releaseUrl =
    status.releaseUrl ||
    (nextVersion ? `https://github.com/darka1pha/GRabbit-APP/releases/tag/v${nextVersion}` : undefined);

  const formattedDate = (() => {
    if (!status.releaseDate) return null;
    const dt = new Date(status.releaseDate);
    if (Number.isNaN(dt.getTime())) return null;
    return dt.toLocaleDateString(language === 'fa' ? 'fa-IR' : 'en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  })();

  const isDownloading = status.state === 'downloading';
  const isDownloaded = status.state === 'downloaded';
  const isAvailable = status.state === 'available';
  const progress = Math.max(0, Math.min(100, status.progressPercent ?? 0));

  return (
    <Modal
      title={t('set.whatsNew')}
      icon={<Sparkles size={16} />}
      onClose={onClose}
      footer={
        <div className="row" style={{ width: '100%', gap: 8 }}>
          {releaseUrl && (
            <button
              type="button"
              className="btn ghost"
              onClick={() => void api.app.openExternal(releaseUrl)}
            >
              <ExternalLink size={14} /> {t('set.viewOnGitHub')}
            </button>
          )}
          <div className="grow" />
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('set.later')}
          </button>
          {isDownloaded ? (
            <button
              type="button"
              className="btn primary"
              onClick={() => void api.updater.install()}
            >
              <RotateCw size={14} /> {t('set.restartAndInstall')}
            </button>
          ) : isAvailable ? (
            <button
              type="button"
              className="btn primary"
              onClick={() => void api.updater.download()}
            >
              <Download size={14} /> {t('set.downloadUpdate')}
            </button>
          ) : isDownloading ? (
            <button type="button" className="btn primary" disabled>
              <LoaderCircle size={14} className="spin" /> {progress}%
            </button>
          ) : null}
        </div>
      }
    >
      <div className="update-dialog-meta">
        <span className="badge info">
          <ArrowUpCircle size={12} />
          {curVersion && nextVersion && curVersion !== nextVersion
            ? `v${curVersion} → v${nextVersion}`
            : nextVersion
              ? `v${nextVersion}`
              : 'GRabbit'}
        </span>
        {formattedDate && <span className="small muted">{formattedDate}</span>}
        {isDownloaded && <span className="badge success">{t('set.updateReady')}</span>}
      </div>

      {isDownloading && (
        <div className="update-dialog-progress">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
            <span className="small">{t('set.downloadingUpdate', { percent: progress })}</span>
            <span className="small muted mono">{progress}%</span>
          </div>
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${progress}%` }} />
          </div>
        </div>
      )}

      {status.state === 'error' && status.error && (
        <div className="banner error" style={{ marginTop: 0, marginBottom: 12 }}>
          <span className="small">{status.error}</span>
        </div>
      )}

      <div className="update-notes-card">
        <div className="small muted" style={{ fontWeight: 600, marginBottom: 8 }}>
          {t('set.releaseNotes')}
        </div>
        <ReleaseNotesBody notes={status.releaseNotes} fallback={t('set.noReleaseNotes')} />
      </div>
    </Modal>
  );
}
