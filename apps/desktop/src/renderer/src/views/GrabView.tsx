import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AudioLines,
  ChevronDown,
  CircleAlert,
  Clipboard,
  Clock,
  Download,
  Film,
  FolderOpen,
  Info,
  Layers,
  LoaderCircle,
  ListMusic,
  Pin,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Music,
  X,
  Zap,
} from 'lucide-react';
import type { AddMediaDownloadRequest, ClipboardLink, MediaItem, MediaOption, PlatformMetadata } from '../../../shared/types';
import { errorText, useI18n } from '../i18n';
import { api, useApp } from '../state';
import { isMagnetLink, parseTimeRange } from '@grabbit/utils';
import { formatBytes, formatDuration, isHttpUrl, looksLikeDirectFile } from '../format';
import { Thumb } from '../components/ui';

const PLATFORM_SUMMARY = 'YouTube · Spotify · Instagram · TikTok · SoundCloud · X · Direct files & Magnets · 1,000+ sites';

const GRAB_HISTORY_KEY = 'grabbit.grab.history';
const GRAB_HISTORY_MAX = 6;

interface RecentGrabItem {
  url: string;
  title: string;
  uploader?: string;
  thumbnailUrl?: string;
  platform: string;
  pinned?: boolean;
}

interface MediaExtrasOptions {
  subtitles: boolean;
  subtitleLang: string;
  embedChapters: boolean;
  sponsorBlock: boolean;
  timeRange: string;
}

const DEFAULT_EXTRAS: MediaExtrasOptions = {
  subtitles: false,
  subtitleLang: 'en',
  embedChapters: false,
  sponsorBlock: false,
  timeRange: '',
};

function sortGrabHistory(items: RecentGrabItem[]): RecentGrabItem[] {
  const pinned = items.filter((i) => i.pinned);
  const unpinned = items.filter((i) => !i.pinned);
  return [...pinned, ...unpinned];
}

function loadGrabHistory(): RecentGrabItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(GRAB_HISTORY_KEY) ?? '[]');
    return Array.isArray(raw) ? sortGrabHistory(raw) : [];
  } catch {
    return [];
  }
}

function saveGrabHistory(items: RecentGrabItem[]): void {
  try {
    const sorted = sortGrabHistory(items);
    const pinnedCount = sorted.filter((i) => i.pinned).length;
    localStorage.setItem(GRAB_HISTORY_KEY, JSON.stringify(sorted.slice(0, Math.max(GRAB_HISTORY_MAX, pinnedCount + 2))));
  } catch {
    // ignore
  }
}

type ViewState =
  | { kind: 'idle' }
  | { kind: 'loading'; text: string }
  | { kind: 'error'; message: string; url?: string }
  | { kind: 'media'; meta: PlatformMetadata }
  | { kind: 'search'; query: string; items: MediaItem[] };

function toRequest(
  item: MediaItem,
  option: MediaOption,
  directory?: string,
  extras?: MediaExtrasOptions
): AddMediaDownloadRequest {
  return {
    url: item.url,
    platform: item.platform,
    mediaId: item.id,
    format: option.format,
    qualityId: option.qualityId,
    title: item.uploader && item.platform === 'spotify' ? `${item.uploader} - ${item.title}` : item.title,
    author: item.uploader,
    thumbnailUrl: item.thumbnailUrl,
    durationSeconds: item.durationSeconds,
    estimatedSizeBytes: option.estimatedSizeBytes,
    directory,
    ...(extras?.subtitles ? { subtitles: true, subtitleLang: extras.subtitleLang.trim() || 'en' } : {}),
    ...(extras?.embedChapters ? { embedChapters: true } : {}),
    ...(extras?.sponsorBlock ? { sponsorBlock: true } : {}),
    ...(extras?.timeRange?.trim() && parseTimeRange(extras.timeRange) ? { timeRange: parseTimeRange(extras.timeRange)!.formatted } : {}),
  };
}

export function GrabView({
  pendingInput,
  clipboardLink,
  onConsumePending,
  onOpenAddDialog,
  onOpenTorrent,
  onAdded,
  embedded = false,
  onOpenManualAdd,
  onOpenBatchAdd,
  onOpenPatternAdd,
}: {
  pendingInput: string | null;
  clipboardLink: ClipboardLink | null;
  onConsumePending(): void;
  onOpenAddDialog(url: string): void;
  /** Magnet links belong in the torrent dialog, not in a media lookup or a search. */
  onOpenTorrent(magnet: string): void;
  onAdded(): void;
  embedded?: boolean;
  onOpenManualAdd?: () => void;
  onOpenBatchAdd?: () => void;
  onOpenPatternAdd?: () => void;
}) {
  const { t } = useI18n();
  const { toast } = useApp();
  const [input, setInput] = useState('');
  const [state, setState] = useState<ViewState>({ kind: 'idle' });
  const [directory, setDirectory] = useState<string | undefined>();
  const [recentGrabs, setRecentGrabs] = useState<RecentGrabItem[]>(loadGrabHistory);
  const [showExtras, setShowExtras] = useState(false);
  const [extras, setExtras] = useState<MediaExtrasOptions>(DEFAULT_EXTRAS);
  const [omnibarFocused, setOmnibarFocused] = useState(false);
  const omnibarWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!omnibarFocused) return;
    const onDown = (e: MouseEvent) => {
      if (omnibarWrapRef.current && !omnibarWrapRef.current.contains(e.target as Node)) {
        setOmnibarFocused(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [omnibarFocused]);

  function togglePinRecent(url: string) {
    setRecentGrabs((prev) => {
      const next = sortGrabHistory(prev.map((r) => (r.url === url ? { ...r, pinned: !r.pinned } : r)));
      saveGrabHistory(next);
      return next;
    });
  }

  async function submit(value = input) {
    const text = value.trim();
    if (!text) return;
    if (isMagnetLink(text)) {
      setInput('');
      onOpenTorrent(text);
      return;
    }
    setInput(text);
    if (isHttpUrl(text)) {
      if (looksLikeDirectFile(text)) {
        onOpenAddDialog(text);
        return;
      }
      setState({ kind: 'loading', text: t('grab.resolving') });
      try {
        const meta = await api.media.resolve(text);
        if (meta.items.length === 0) {
          setState({ kind: 'error', message: t('grab.notMedia'), url: text });
        } else {
          setState({ kind: 'media', meta });
          const first = meta.items[0];
          if (first) {
            setRecentGrabs((prev) => {
              const existing = prev.find((r) => r.url === text);
              const entry: RecentGrabItem = {
                url: text,
                title: meta.isCollection ? meta.title || first.title : first.title,
                uploader: meta.artistOrAuthor || first.uploader,
                thumbnailUrl: meta.thumbnailUrl || first.thumbnailUrl,
                platform: first.platform,
                pinned: existing?.pinned,
              };
              const next = sortGrabHistory([entry, ...prev.filter((r) => r.url !== text)]);
              saveGrabHistory(next);
              return next;
            });
          }
        }
      } catch (err) {
        setState({ kind: 'error', message: errorText(t, err), url: text });
      }
    } else {
      setState({ kind: 'loading', text: t('grab.searching') });
      try {
        setState({ kind: 'search', query: text, items: await api.media.search(text, 20) });
      } catch (err) {
        setState({ kind: 'error', message: errorText(t, err) });
      }
    }
  }

  // Links / queries handed over from other views or the tray
  useEffect(() => {
    if (pendingInput) {
      onConsumePending();
      void submit(pendingInput);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingInput]);

  async function add(requests: AddMediaDownloadRequest[]) {
    try {
      const added = await api.downloads.addMedia(requests);
      toast(t('grab.added', { count: added.length }), 'success', embedded ? undefined : { label: t('nav.downloads'), run: onAdded });
      if (embedded) {
        setState({ kind: 'idle' });
        setInput('');
      }
    } catch (err) {
      toast(errorText(t, err), 'error');
    }
  }

  const showClipboard = clipboardLink && clipboardLink.url !== input && state.kind !== 'loading';

  if (embedded) {
    const showQuickPopover = omnibarFocused && !input.trim() && state.kind === 'idle' && (recentGrabs.length > 0 || Boolean(onOpenPatternAdd));
    return (
      <div className="omnibar-wrap" ref={omnibarWrapRef}>
        <div className="omnibar-row">
          <form
            className="omnibar"
            onSubmit={(e) => {
              e.preventDefault();
              setOmnibarFocused(false);
              void submit();
            }}
          >
            <button
              type="button"
              className="btn ghost icon sm"
              title={t('grab.paste')}
              onClick={async () => {
                const text = (await navigator.clipboard.readText().catch(() => '')).trim();
                if (text) {
                  setOmnibarFocused(false);
                  void submit(text);
                }
              }}
            >
              <Clipboard size={15} />
            </button>
            <input
              value={input}
              placeholder={t('grab.placeholder')}
              onFocus={() => setOmnibarFocused(true)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setOmnibarFocused(false);
                  (e.currentTarget as HTMLInputElement).blur();
                }
              }}
              onChange={(e) => setInput(e.target.value)}
              spellCheck={false}
            />
            {input && (
              <button
                type="button"
                className="btn ghost icon sm"
                title={t('common.clear')}
                onClick={() => {
                  setInput('');
                  if (state.kind !== 'idle') setState({ kind: 'idle' });
                }}
              >
                <X size={15} />
              </button>
            )}
            <button className="btn primary sm omnibar-submit" type="submit" disabled={!input.trim() || state.kind === 'loading'}>
              {state.kind === 'loading' ? (
                <LoaderCircle size={14} className="spin" />
              ) : isHttpUrl(input) || isMagnetLink(input) || !input.trim() ? (
                <Download size={14} />
              ) : (
                <Search size={14} />
              )}
              <span>{isHttpUrl(input) || isMagnetLink(input) || !input.trim() ? t('grab.button') : t('grab.search')}</span>
            </button>
          </form>

          {onOpenManualAdd && (
            <button
              type="button"
              className="btn omnibar-action-btn"
              onClick={onOpenManualAdd}
              title={`${t('dl.add')} (Ctrl+N)`}
            >
              <Plus size={15} />
              <span>{t('dl.add')}</span>
            </button>
          )}
          {onOpenBatchAdd && (
            <button
              type="button"
              className="btn omnibar-action-btn"
              onClick={onOpenBatchAdd}
              title={t('dl.addBatch')}
            >
              <Layers size={14} />
              <span className="hide-narrow">{t('dl.addBatch')}</span>
            </button>
          )}
        </div>

        <AnimatePresence>
          {showQuickPopover && (
            <motion.div
              className="omnibar-popover"
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.14 }}
            >
              <div className="omnibar-quick-chips">
                {onOpenBatchAdd && (
                  <button
                    type="button"
                    className="omnibar-quick-chip"
                    onClick={() => {
                      setOmnibarFocused(false);
                      onOpenBatchAdd();
                    }}
                  >
                    <Layers size={13} />
                    <span>{t('dl.addBatch')}</span>
                  </button>
                )}
                {onOpenPatternAdd && (
                  <button
                    type="button"
                    className="omnibar-quick-chip"
                    onClick={() => {
                      setOmnibarFocused(false);
                      onOpenPatternAdd();
                    }}
                  >
                    <Zap size={13} />
                    <span>{t('add.modePattern')}</span>
                  </button>
                )}
              </div>

              {recentGrabs.length > 0 && (
                <div className="omnibar-recents">
                  <div className="omnibar-recents-head">
                    <span className="row" style={{ gap: 6 }}>
                      <Clock size={12} className="muted" />
                      <span className="small muted">{t('grab.recent')}</span>
                    </span>
                    <button
                      type="button"
                      className="btn ghost xs"
                      onClick={() => {
                        setRecentGrabs([]);
                        saveGrabHistory([]);
                      }}
                    >
                      {t('common.clear')}
                    </button>
                  </div>
                  <div className="omnibar-recents-list">
                    {recentGrabs.map((r) => (
                      <div
                        key={r.url}
                        className={`omnibar-recent-row ${r.pinned ? 'pinned' : ''}`}
                        onClick={() => {
                          setOmnibarFocused(false);
                          void submit(r.url);
                        }}
                      >
                        <Thumb src={r.thumbnailUrl} className="omnibar-recent-thumb" />
                        <div className="omnibar-recent-info">
                          <div className="ellipsis" style={{ fontWeight: 550, fontSize: 12.5 }}>{r.title}</div>
                          <div className="small muted ellipsis">{r.uploader || r.platform}</div>
                        </div>
                        <span className="badge">{r.platform}</span>
                        <button
                          type="button"
                          className={`btn ghost sm icon recent-pin-btn ${r.pinned ? 'pinned' : ''}`}
                          title={r.pinned ? t('grab.unpinRecent') : t('grab.pinRecent')}
                          onClick={(e) => {
                            e.stopPropagation();
                            togglePinRecent(r.url);
                          }}
                        >
                          <Pin size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {showClipboard && (
            <motion.div
              className="omnibar-clipboard"
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.16 }}
            >
              <Sparkles size={14} color="var(--accent)" />
              <span className="small ellipsis mono grow">{clipboardLink.url}</span>
              <button
                type="button"
                className="btn sm primary"
                onClick={() =>
                  clipboardLink.kind === 'file'
                    ? onOpenAddDialog(clipboardLink.url)
                    : clipboardLink.kind === 'torrent'
                      ? onOpenTorrent(clipboardLink.url)
                      : void submit(clipboardLink.url)
                }
              >
                {t('grab.useIt')}
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {state.kind !== 'idle' && (
            <motion.div
              className="omnibar-sheet"
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
            >
              <div className="omnibar-sheet-head">
                <span className="small muted">
                  {state.kind === 'loading'
                    ? state.text
                    : state.kind === 'search'
                      ? `${t('grab.search')}: “${state.query}”`
                      : state.kind === 'media'
                        ? state.meta.title || state.meta.items[0]?.title
                        : t('dl.error')}
                </span>
                <button
                  type="button"
                  className="btn ghost icon sm"
                  title={t('common.close')}
                  onClick={() => setState({ kind: 'idle' })}
                >
                  <X size={15} />
                </button>
              </div>
              <div className="omnibar-sheet-body">
                {state.kind === 'loading' && (
                  <div className="card media-card skeleton-card" style={{ marginTop: 0 }}>
                    <div className="skeleton-box" style={{ aspectRatio: '16 / 9', borderRadius: 10 }} />
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, justifyContent: 'center' }}>
                      <div className="row" style={{ gap: 10 }}>
                        <LoaderCircle size={18} className="spin" color="var(--accent)" />
                        <b style={{ color: 'var(--accent)' }}>{state.text}</b>
                      </div>
                      <div className="skeleton-box" style={{ height: 20, width: '75%' }} />
                      <div className="skeleton-box" style={{ height: 14, width: '40%' }} />
                    </div>
                  </div>
                )}

                {state.kind === 'error' && (
                  <div className="banner error" style={{ marginTop: 0 }}>
                    <CircleAlert size={17} />
                    <div className="grow">{state.message}</div>
                    {state.url && (
                      <button className="btn sm" onClick={() => onOpenAddDialog(state.url!)}>
                        <Download size={14} /> {t('grab.asFile')}
                      </button>
                    )}
                  </div>
                )}

                {state.kind === 'media' && !state.meta.isCollection && (
                  <SingleMedia
                    item={state.meta.items[0]}
                    directory={directory}
                    onDirectory={setDirectory}
                    onDownload={(item, option) => void add([toRequest(item, option, directory, extras)])}
                  />
                )}

                {state.kind === 'media' && state.meta.isCollection && (
                  <Collection
                    meta={state.meta}
                    directory={directory}
                    extras={extras}
                    onDirectory={setDirectory}
                    onDownload={(requests) => void add(requests)}
                  />
                )}

                {state.kind === 'media' && (
                  <ExtrasBar
                    extras={extras}
                    availableSubtitleLangs={state.meta.items[0]?.availableSubtitleLangs}
                    open={showExtras}
                    onToggle={() => setShowExtras((v) => !v)}
                    onChange={setExtras}
                  />
                )}

                {state.kind === 'search' && (
                  <SearchResults
                    query={state.query}
                    items={state.items}
                    onQuick={(item, format) => void quickAdd(item, format)}
                    onMore={(item) => void submit(item.url)}
                  />
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="page-narrow">
        <div className="hero">
          <h1>{t('grab.title')}</h1>
          <p>{t('grab.subtitle')}</p>
          <form
            className="grab-bar"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <button
              type="button"
              className="btn ghost icon"
              title={t('grab.paste')}
              onClick={async () => {
                const text = (await navigator.clipboard.readText().catch(() => '')).trim();
                if (text) void submit(text);
              }}
            >
              <Clipboard size={17} />
            </button>
            <input value={input} placeholder={t('grab.placeholder')} onChange={(e) => setInput(e.target.value)} autoFocus spellCheck={false} />
            {input && (
              <button
                type="button"
                className="btn ghost icon"
                title={t('common.clear')}
                onClick={() => {
                  setInput('');
                  if (state.kind !== 'idle') setState({ kind: 'idle' });
                }}
              >
                <X size={16} />
              </button>
            )}
            <button className="btn primary lg" type="submit" disabled={!input.trim() || state.kind === 'loading'}>
              {isHttpUrl(input) || isMagnetLink(input) || !input.trim() ? <Download size={17} /> : <Search size={17} />}
              {isHttpUrl(input) || isMagnetLink(input) || !input.trim() ? t('grab.button') : t('grab.search')}
            </button>
          </form>
          <div className="platforms-line">{PLATFORM_SUMMARY}</div>
          <AnimatePresence>
            {showClipboard && (
              <motion.div
                className="banner"
                initial={{ opacity: 0, y: -8, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.98 }}
                transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              >
                <Sparkles size={17} color="var(--accent)" />
                <div className="grow">
                  <b>{t('grab.clipboardDetected')}</b>
                  <div className="small ellipsis mono">{clipboardLink.url}</div>
                </div>
                <button
                  className="btn sm primary"
                  onClick={() =>
                    clipboardLink.kind === 'file'
                      ? onOpenAddDialog(clipboardLink.url)
                      : clipboardLink.kind === 'torrent'
                        ? onOpenTorrent(clipboardLink.url)
                        : void submit(clipboardLink.url)
                  }
                >
                  {t('grab.useIt')}
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {state.kind === 'loading' && (
          <motion.div
            className="card media-card skeleton-card"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22 }}
          >
            <div className="skeleton-box" style={{ aspectRatio: '16 / 9', borderRadius: 10 }} />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, justifyContent: 'center' }}>
              <div className="row" style={{ gap: 10 }}>
                <LoaderCircle size={20} className="spin" color="var(--accent)" />
                <b style={{ color: 'var(--accent)' }}>{state.text}</b>
              </div>
              <div className="skeleton-box" style={{ height: 22, width: '78%' }} />
              <div className="skeleton-box" style={{ height: 14, width: '42%' }} />
              <div className="row" style={{ gap: 8, marginTop: 8 }}>
                <div className="skeleton-box" style={{ height: 46, width: 130 }} />
                <div className="skeleton-box" style={{ height: 46, width: 130 }} />
                <div className="skeleton-box" style={{ height: 46, width: 130 }} />
              </div>
            </div>
          </motion.div>
        )}

        {state.kind === 'error' && (
          <motion.div
            className="banner error"
            style={{ marginTop: 18 }}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.2 }}
          >
            <CircleAlert size={18} />
            <div className="grow">{state.message}</div>
            {state.url && (
              <button className="btn sm" onClick={() => onOpenAddDialog(state.url!)}>
                <Download size={14} /> {t('grab.asFile')}
              </button>
            )}
          </motion.div>
        )}

        {state.kind === 'media' && !state.meta.isCollection && (
          <SingleMedia
            item={state.meta.items[0]}
            directory={directory}
            onDirectory={setDirectory}
            onDownload={(item, option) => void add([toRequest(item, option, directory, extras)])}
          />
        )}

        {state.kind === 'media' && state.meta.isCollection && (
          <Collection
            meta={state.meta}
            directory={directory}
            extras={extras}
            onDirectory={setDirectory}
            onDownload={(requests) => void add(requests)}
          />
        )}

        {state.kind === 'media' && (
          <ExtrasBar
            extras={extras}
            availableSubtitleLangs={state.meta.items[0]?.availableSubtitleLangs}
            open={showExtras}
            onToggle={() => setShowExtras((v) => !v)}
            onChange={setExtras}
          />
        )}

        {state.kind === 'search' && (
          <SearchResults
            query={state.query}
            items={state.items}
            onQuick={(item, format) => void quickAdd(item, format)}
            onMore={(item) => void submit(item.url)}
          />
        )}

        {state.kind === 'idle' && (
          <>
            <div className="tips">
              <div className="card tip">
                <Clipboard size={18} />
                <span>{t('grab.hint1')}</span>
              </div>
              <div className="card tip">
                <Music size={18} />
                <span>{t('grab.hint2')}</span>
              </div>
            </div>

            {recentGrabs.length > 0 && (
              <div className="recent-grabs">
                <div className="row" style={{ marginBottom: 10 }}>
                  <Clock size={14} className="muted" />
                  <b className="small muted" style={{ textTransform: 'uppercase', letterSpacing: 0.5 }}>
                    {t('grab.recent')}
                  </b>
                  <div className="grow" />
                  <button
                    className="btn ghost sm"
                    onClick={() => {
                      setRecentGrabs([]);
                      saveGrabHistory([]);
                    }}
                  >
                    {t('common.clear')}
                  </button>
                </div>
                <div className="recent-grid">
                  {recentGrabs.map((r, i) => (
                    <motion.div
                      key={r.url}
                      className={`card recent-card ${r.pinned ? 'pinned' : ''}`}
                      onClick={() => void submit(r.url)}
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      whileHover={{ y: -2, scale: 1.01 }}
                      whileTap={{ scale: 0.98 }}
                      transition={{ duration: 0.2, delay: i * 0.03 }}
                    >
                      <Thumb src={r.thumbnailUrl} className="recent-thumb" />
                      <div className="recent-info">
                        <div className="ellipsis" style={{ fontWeight: 600, fontSize: 13 }}>
                          {r.title}
                        </div>
                        <div className="small muted ellipsis">{r.uploader || r.platform}</div>
                      </div>
                      <span className="badge">{r.platform}</span>
                      <button
                        type="button"
                        className={`btn ghost sm icon recent-pin-btn ${r.pinned ? 'pinned' : ''}`}
                        title={r.pinned ? t('grab.unpinRecent') : t('grab.pinRecent')}
                        aria-label={r.pinned ? t('grab.unpinRecent') : t('grab.pinRecent')}
                        onClick={(e) => {
                          e.stopPropagation();
                          togglePinRecent(r.url);
                        }}
                      >
                        <Pin size={13} />
                      </button>
                    </motion.div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );

  async function quickAdd(item: MediaItem, format: 'audio' | 'video') {
    const s = await api.settings.get();
    const option: MediaOption =
      format === 'audio'
        ? { format: 'audio', qualityId: s.media.defaultAudioFormat, label: '', extension: s.media.defaultAudioFormat }
        : { format: 'video', qualityId: s.media.defaultVideoQuality, label: '', extension: 'mp4' };
    await add([toRequest(item, option, undefined, extras)]);
  }
}

function ExtrasBar({
  extras,
  availableSubtitleLangs,
  open,
  onToggle,
  onChange,
}: {
  extras: MediaExtrasOptions;
  availableSubtitleLangs?: string[];
  open: boolean;
  onToggle(): void;
  onChange(next: MediaExtrasOptions): void;
}) {
  const { t, language } = useI18n();
  const [customSubMode, setCustomSubMode] = useState(false);
  const langs = availableSubtitleLangs ?? [];
  const hasDetectedLangs = langs.length > 0;
  const presetValue = 'en,fa';
  const isKnownChoice = extras.subtitleLang === presetValue || langs.includes(extras.subtitleLang);
  const selectValue = customSubMode || !isKnownChoice ? '__custom__' : extras.subtitleLang;

  const activeCount =
    (extras.subtitles ? 1 : 0) +
    (extras.embedChapters ? 1 : 0) +
    (extras.sponsorBlock ? 1 : 0) +
    (extras.timeRange.trim() ? 1 : 0);
  const rangeInvalid = extras.timeRange.trim().length > 0 && !parseTimeRange(extras.timeRange);

  return (
    <div className="card extras-bar">
      <button type="button" className="extras-toggle" onClick={onToggle} aria-expanded={open}>
        <SlidersHorizontal size={14} className="muted" />
        <span className="grow" style={{ textAlign: 'start', fontWeight: 600, fontSize: 13 }}>
          {t('grab.extras')}
        </span>
        {activeCount > 0 && <span className="badge accent">{activeCount}</span>}
        <ChevronDown size={14} style={{ transform: open ? 'rotate(180deg)' : undefined, transition: 'transform 0.15s' }} />
      </button>
      {open && (
        <div className="extras-body">
          <label className="extras-check">
            <input
              type="checkbox"
              checked={extras.subtitles}
              onChange={(e) => onChange({ ...extras, subtitles: e.target.checked })}
            />
            <span>{t('grab.subtitles')}</span>
          </label>
          {extras.subtitles && (
            <label className="extras-lang">
              <span className="small muted">{t('grab.subtitleLang')}</span>
              {hasDetectedLangs ? (
                <>
                  <select
                    className="select sm"
                    value={selectValue}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '__custom__') {
                        setCustomSubMode(true);
                      } else {
                        setCustomSubMode(false);
                        onChange({ ...extras, subtitleLang: val });
                      }
                    }}
                  >
                    <option value={presetValue}>
                      {language === 'fa' ? 'خودکار (en, fa)' : 'Auto (en, fa)'}
                    </option>
                    {langs.map((code) => (
                      <option key={code} value={code}>
                        {code}
                      </option>
                    ))}
                    <option value="__custom__">
                      {language === 'fa' ? 'دلخواه…' : 'Custom…'}
                    </option>
                  </select>
                  {selectValue === '__custom__' && (
                    <input
                      className="input mono"
                      value={extras.subtitleLang}
                      placeholder="en,fa"
                      onChange={(e) => onChange({ ...extras, subtitleLang: e.target.value })}
                    />
                  )}
                </>
              ) : (
                <input
                  className="input mono"
                  value={extras.subtitleLang}
                  placeholder="en,fa"
                  onChange={(e) => onChange({ ...extras, subtitleLang: e.target.value })}
                />
              )}
            </label>
          )}
          <label className="extras-check">
            <input
              type="checkbox"
              checked={extras.embedChapters}
              onChange={(e) => onChange({ ...extras, embedChapters: e.target.checked })}
            />
            <span>{t('grab.embedChapters')}</span>
          </label>
          <label className="extras-check">
            <input
              type="checkbox"
              checked={extras.sponsorBlock}
              onChange={(e) => onChange({ ...extras, sponsorBlock: e.target.checked })}
            />
            <span>{t('grab.sponsorBlock')}</span>
          </label>
          <label className="extras-lang">
            <span className="small muted">{t('grab.timeRange')}</span>
            <input
              className="input mono"
              value={extras.timeRange}
              placeholder={t('grab.timeRangePlaceholder')}
              onChange={(e) => onChange({ ...extras, timeRange: e.target.value })}
            />
            {rangeInvalid && <span className="small" style={{ color: 'var(--danger)' }}>{t('grab.timeRangeInvalid')}</span>}
          </label>
        </div>
      )}
    </div>
  );
}

function OptionTile({ option, selected, onSelect }: { option: MediaOption; selected: boolean; onSelect(): void }) {
  const { t, language } = useI18n();
  return (
    <motion.button
      className={`option ${selected ? 'selected' : ''}`}
      onClick={onSelect}
      onDoubleClick={onSelect}
      whileHover={{ scale: 1.02 }}
      whileTap={{ scale: 0.97 }}
      transition={{ type: 'spring', stiffness: 450, damping: 30 }}
    >
      <b>
        {option.label}
        {option.isOriginalQuality && <span className="badge accent">{t('grab.originalQuality')}</span>}
      </b>
      <span>{option.estimatedSizeBytes ? `~${formatBytes(option.estimatedSizeBytes, language)}` : option.extension.toUpperCase()}</span>
    </motion.button>
  );
}

function SingleMedia({
  item,
  directory,
  onDirectory,
  onDownload,
}: {
  item: MediaItem;
  directory?: string;
  onDirectory(dir: string | undefined): void;
  onDownload(item: MediaItem, option: MediaOption): void;
}) {
  const { t, language } = useI18n();
  const { settings } = useApp();
  const audio = item.availableOptions.filter((o) => o.format === 'audio');
  const video = item.availableOptions.filter((o) => o.format === 'video');

  const presets = useMemo(() => {
    const sortedVideo = [...video].sort((a, b) => (parseInt(b.qualityId, 10) || 0) - (parseInt(a.qualityId, 10) || 0));
    const bestVideo = sortedVideo[0];
    const compact720 = sortedVideo.find((o) => o.qualityId === '720p') ?? sortedVideo.find((o) => (parseInt(o.qualityId, 10) || 0) <= 720);
    const audioMp3 = audio.find((o) => o.qualityId === 'mp3' || o.qualityId.startsWith('mp3')) ?? audio[0];
    const list: Array<{ id: string; label: string; option: MediaOption }> = [];
    if (bestVideo) list.push({ id: 'best', label: t('grab.presetBest'), option: bestVideo });
    if (audioMp3) list.push({ id: 'audio', label: t('grab.presetAudio'), option: audioMp3 });
    if (compact720 && compact720 !== bestVideo) list.push({ id: 'compact', label: t('grab.presetMobile'), option: compact720 });
    return list;
  }, [audio, video, t]);

  const preferred = useMemo(() => {
    const wantAudio = settings?.media.defaultAudioFormat ?? 'mp3';
    const wantVideo = settings?.media.defaultVideoQuality ?? '1080p';
    return (
      video.find((o) => o.qualityId === wantVideo) ??
      video.find((o) => parseInt(o.qualityId, 10) <= parseInt(wantVideo, 10)) ??
      video[0] ??
      audio.find((o) => o.qualityId === wantAudio || (wantAudio === 'mp3' && o.qualityId.startsWith('mp3'))) ??
      audio[0]
    );
  }, [item, settings]); // eslint-disable-line react-hooks/exhaustive-deps
  const [choice, setChoice] = useState<MediaOption | undefined>(preferred);
  useEffect(() => setChoice(preferred), [preferred]);

  return (
    <motion.div
      className="card media-card"
      initial={{ opacity: 0, y: 12, scale: 0.99 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
    >
      <div className="thumb-wrap">
        <Thumb src={item.thumbnailUrl} square={item.platform === 'spotify' || item.platform === 'soundcloud'} />
        {item.durationSeconds ? <span className="duration">{formatDuration(item.durationSeconds, language)}</span> : null}
      </div>
      <div>
        <h2>{item.title}</h2>
        {item.uploader && <div className="muted">{item.uploader}</div>}
        {!item.isDownloadable ? (
          <div className="banner error">
            <CircleAlert size={17} />
            <span className="grow">{item.unavailableReason ?? t('grab.unavailable')}</span>
          </div>
        ) : (
          <>
            {presets.length > 0 && (
              <div className="grab-presets">
                {presets.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`grab-preset-pill ${choice === p.option ? 'active' : ''}`}
                    onClick={() => setChoice(p.option)}
                  >
                    <Sparkles size={12} /> {p.label}
                  </button>
                ))}
              </div>
            )}
            {audio.length > 0 && (
              <div className="option-group">
                <h4>
                  <AudioLines size={14} /> {t('grab.audio')}
                </h4>
                <div className="options">
                  {audio.map((o) => (
                    <OptionTile key={o.qualityId} option={o} selected={choice === o} onSelect={() => setChoice(o)} />
                  ))}
                </div>
              </div>
            )}
            {video.length > 0 && (
              <div className="option-group">
                <h4>
                  <Film size={14} /> {t('grab.video')}
                </h4>
                <div className="options">
                  {video.map((o) => (
                    <OptionTile key={o.qualityId} option={o} selected={choice === o} onSelect={() => setChoice(o)} />
                  ))}
                </div>
              </div>
            )}
            <div className="row" style={{ marginTop: 18 }}>
              <button className="btn primary lg" disabled={!choice} onClick={() => choice && onDownload(item, choice)}>
                <Download size={17} /> {t('grab.download')}
              </button>
              <button
                className="btn ghost sm"
                title={directory ?? t('grab.default')}
                onClick={async () => {
                  const dir = await api.settings.chooseDirectory(directory);
                  if (dir) onDirectory(dir);
                }}
              >
                <FolderOpen size={14} />
                <span className="ellipsis" style={{ maxWidth: 260 }}>
                  {t('grab.saveTo')}: {directory ?? t('grab.default')}
                </span>
              </button>
            </div>
          </>
        )}
      </div>
    </motion.div>
  );
}

function Collection({
  meta,
  directory,
  extras,
  onDirectory,
  onDownload,
}: {
  meta: PlatformMetadata;
  directory?: string;
  extras: MediaExtrasOptions;
  onDirectory(dir: string | undefined): void;
  onDownload(requests: AddMediaDownloadRequest[]): void;
}) {
  const { t, language } = useI18n();
  const { settings } = useApp();
  const downloadable = meta.items.filter((i) => i.isDownloadable);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(downloadable.map((i) => i.id)));
  const audioOnly = meta.items.every((i) => i.availableOptions.every((o) => o.format === 'audio'));
  const defaultAudio = settings?.media.defaultAudioFormat ?? 'mp3';
  const [format, setFormat] = useState<string>(audioOnly ? defaultAudio : `audio:${defaultAudio}`);

  useEffect(() => {
    setFormat(audioOnly ? defaultAudio : `audio:${defaultAudio}`);
  }, [audioOnly, defaultAudio]);

  useEffect(() => setSelected(new Set(meta.items.filter((i) => i.isDownloadable).map((i) => i.id))), [meta]);

  const formatChoices: { value: string; label: string }[] = audioOnly
    ? [
        { value: 'mp3', label: 'MP3' },
        { value: 'm4a', label: 'M4A' },
      ]
    : [
        { value: 'audio:mp3', label: `${t('grab.audio')} MP3` },
        { value: 'audio:m4a', label: `${t('grab.audio')} M4A` },
        ...['2160p', '1440p', '1080p', '720p', '480p', '360p'].map((q) => ({ value: `video:${q}`, label: `${t('grab.video')} ${q}` })),
      ];

  function optionFor(): MediaOption {
    const [kind, quality] = audioOnly
      ? ['audio', format.includes(':') ? format.split(':')[1] : format]
      : format.includes(':')
        ? format.split(':')
        : ['audio', format];
    return kind === 'audio'
      ? { format: 'audio', qualityId: quality || defaultAudio, label: '', extension: quality || defaultAudio }
      : { format: 'video', qualityId: quality || '1080p', label: '', extension: 'mp4' };
  }

  return (
    <motion.div
      className="card card-pad"
      style={{ marginTop: 18 }}
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
    >
      <div className="row" style={{ alignItems: 'flex-start', gap: 16 }}>
        <div style={{ width: 96, flexShrink: 0 }}>
          <Thumb src={meta.thumbnailUrl ?? meta.items[0]?.thumbnailUrl} square />
        </div>
        <div className="grow">
          <div className="row small muted">
            <ListMusic size={14} /> {t('grab.tracks', { count: meta.items.length })}
          </div>
          <h2 style={{ margin: '2px 0', fontSize: 19 }} className="selectable">
            {meta.title}
          </h2>
          {meta.artistOrAuthor && <div className="muted">{meta.artistOrAuthor}</div>}
        </div>
      </div>

      {meta.truncated && (
        <div className="banner" style={{ marginTop: 14 }}>
          <Info size={17} color="var(--accent)" />
          <span className="grow small">{t('grab.truncated', { count: meta.items.length })}</span>
        </div>
      )}

      <div className="row" style={{ marginTop: 14, flexWrap: 'wrap' }}>
        <button className="btn sm" onClick={() => setSelected(new Set(downloadable.map((i) => i.id)))}>
          {t('grab.selectAll')}
        </button>
        <button className="btn sm" onClick={() => setSelected(new Set())}>
          {t('grab.selectNone')}
        </button>
        <button
          className="btn ghost sm"
          title={directory ?? t('grab.default')}
          onClick={async () => {
            const dir = await api.settings.chooseDirectory(directory);
            if (dir) onDirectory(dir);
          }}
        >
          <FolderOpen size={14} />
          <span className="ellipsis" style={{ maxWidth: 220 }}>
            {t('grab.saveTo')}: {directory ?? t('grab.default')}
          </span>
        </button>
        <div className="grow" />
        <span className="small muted">{t('grab.formatForAll')}</span>
        <select className="select" value={format} onChange={(e) => setFormat(e.target.value)}>
          {formatChoices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
        <button
          className="btn primary"
          disabled={selected.size === 0}
          onClick={() => {
            const option = optionFor();
            onDownload(meta.items.filter((i) => selected.has(i.id)).map((i) => toRequest(i, option, directory, extras)));
          }}
        >
          <Download size={16} /> {t('grab.downloadSelected', { count: selected.size })}
        </button>
      </div>

      <div className="track-list">
        {meta.items.map((item, index) => (
          <label key={`${item.id}-${index}`} className={`track ${item.isDownloadable ? '' : 'unavailable'}`}>
            <input
              type="checkbox"
              disabled={!item.isDownloadable}
              checked={selected.has(item.id)}
              onChange={(e) =>
                setSelected((prev) => {
                  const next = new Set(prev);
                  if (e.target.checked) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                })
              }
            />
            <span className="index">{index + 1}</span>
            <span className="ellipsis">
              <b style={{ fontWeight: 550 }}>{item.title}</b>
              {item.uploader && <span className="muted"> · {item.uploader}</span>}
            </span>
            <span className="small muted">{formatDuration(item.durationSeconds, language)}</span>
          </label>
        ))}
      </div>
    </motion.div>
  );
}

function SearchResults({
  query,
  items,
  onQuick,
  onMore,
}: {
  query: string;
  items: MediaItem[];
  onQuick(item: MediaItem, format: 'audio' | 'video'): void;
  onMore(item: MediaItem): void;
}) {
  const { t, language } = useI18n();
  if (items.length === 0) {
    return (
      <div className="empty">
        <Search size={28} />
        <p>{t('grab.noResults')}</p>
      </div>
    );
  }
  return (
    <div style={{ marginTop: 20 }}>
      <div className="small muted">{t('grab.results', { query })}</div>
      <div className="result-list">
        {items.map((item, i) => (
          <motion.div
            key={item.id}
            className="result"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.2, delay: Math.min(i * 0.025, 0.25) }}
          >
            <div className="thumb-wrap">
              <Thumb src={item.thumbnailUrl} />
              {item.durationSeconds ? <span className="duration">{formatDuration(item.durationSeconds, language)}</span> : null}
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="title selectable">{item.title}</div>
              <div className="small muted ellipsis">{item.uploader}</div>
            </div>
            <div className="actions">
              <button className="btn sm" title={t('grab.audio')} onClick={() => onQuick(item, 'audio')}>
                <AudioLines size={14} /> {t('grab.audio')}
              </button>
              <button className="btn sm" title={t('grab.video')} onClick={() => onQuick(item, 'video')}>
                <Film size={14} /> {t('grab.video')}
              </button>
              <button className="btn sm ghost" onClick={() => onMore(item)}>
                <Zap size={14} /> {t('grab.more')}
              </button>
            </div>
          </motion.div>
        ))}
      </div>
    </div>
  );
}
