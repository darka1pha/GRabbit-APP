import { useEffect, useState } from 'react';
import { HardDriveDownload } from 'lucide-react';
import { useI18n } from '../../i18n';
import { type DownloadSummary, formatBytes, formatPercent, formatSpeed } from '../../format';
import { useDownloadsAggregate } from '../../downloads-store';
import { ProgressBar } from '../../components/ui';
import { Sparkline } from '../../components/Sparkline';
import type { StatusFilter } from './model';

const HISTORY_LIMIT = 24;

/** Live throughput & overall progress strip: expands when active, collapses to a slim summary when idle. */
export function DownloadsHeroStrip({
  summary,
  counts,
}: {
  summary: DownloadSummary;
  counts: Record<StatusFilter, number>;
  filter?: StatusFilter;
  onFilter?: (next: StatusFilter) => void;
}) {
  const { t, language } = useI18n();
  const aggregate = useDownloadsAggregate();
  const [speedHistory, setSpeedHistory] = useState<number[]>([]);

  const isLive = aggregate.active > 0 || summary.active > 0;
  const activeCount = Math.max(aggregate.active, summary.active);
  const currentSpeed = isLive ? aggregate.speed : 0;

  useEffect(() => {
    if (!isLive) {
      setSpeedHistory((prev) => (prev.length === 0 || prev[prev.length - 1] === 0 ? prev : [...prev.slice(-(HISTORY_LIMIT - 1)), 0]));
      return;
    }
    setSpeedHistory((prev) => [...prev.slice(-(HISTORY_LIMIT - 1)), aggregate.speed]);
    const timer = setInterval(() => {
      setSpeedHistory((prev) => [...prev.slice(-(HISTORY_LIMIT - 1)), aggregate.speed]);
    }, 1000);
    return () => clearInterval(timer);
  }, [isLive, aggregate.speed]);

  if (!isLive) {
    return null;
  }

  const progressFraction =
    aggregate.percent !== null
      ? Math.max(0, Math.min(1, aggregate.percent / 100))
      : summary.overallProgress;

  return (
    <div className="dl-hero-strip dl-hero-strip-live">
      <div className="dl-hero-card throughput is-live">
        <div className="dl-hero-top">
          <span className="dl-hero-label">
            <span className="live-stat-dot pulsing" />
            {t('dl.summary.throughput')}
          </span>
          <span className="dl-hero-badge accent">
            {t('dl.active', { count: activeCount })}
          </span>
        </div>
        <div className="dl-hero-main">
          <div className="dl-hero-value">{formatSpeed(currentSpeed, language) || '0 B/s'}</div>
          <Sparkline
            data={speedHistory}
            width={108}
            height={24}
            stroke="var(--accent)"
            fill="var(--accent-soft)"
          />
        </div>
      </div>

      <div className="dl-hero-card">
        <div className="dl-hero-top">
          <span className="dl-hero-label">
            <HardDriveDownload size={13} />
            {progressFraction !== null ? t('dl.summary.overall') : t('dl.summary.downloaded')}
          </span>
          {progressFraction !== null && (
            <span className="dl-hero-badge">{formatPercent(progressFraction, language)}</span>
          )}
        </div>
        <div className="dl-hero-size-row">
          <b className="dl-hero-value-sm">{formatBytes(summary.receivedBytes, language)}</b>
          {summary.totalBytes > 0 && (
            <span className="small muted">/ {formatBytes(summary.totalBytes, language)}</span>
          )}
        </div>
        {progressFraction !== null && (
          <ProgressBar
            value={progressFraction * 100}
            state={counts.active === 0 && progressFraction >= 1 ? 'done' : undefined}
          />
        )}
      </div>
    </div>
  );
}
