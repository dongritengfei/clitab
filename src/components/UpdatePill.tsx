import React from 'react';
import { useUpdater } from '../hooks/useUpdater';
import type { UpdateProgressPayload } from '../types';

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function progressPercent(progress: UpdateProgressPayload | null): number | null {
  if (!progress || !progress.total || progress.total <= 0) return null;
  return Math.min(100, Math.round((progress.downloaded / progress.total) * 100));
}

/* WKWebView's tap-to-click synthesis intermittently drops the synthesized
   click while mousedown always arrives (see TabItem/the New output pill), so
   primary actions fire on left-button mousedown; onClick stays for keyboard
   activation (detail === 0). */
function pressHandlers(action: () => void) {
  return {
    onMouseDown: (event: React.MouseEvent) => {
      if (event.button === 0) {
        event.preventDefault();
        action();
      }
    },
    onClick: (event: React.MouseEvent) => {
      if (event.detail === 0) action();
    },
  };
}

/**
 * Top-right update prompt: appears when a newer release is found at launch or
 * from Check for Updates. Clicking downloads the DMG with inline progress and
 * opens the installer; the × hides this version until the next release.
 */
export const UpdatePill: React.FC = () => {
  const {
    phase,
    info,
    progress,
    error,
    visible,
    dismiss,
    startDownload,
    openInstaller,
    openReleasePage,
  } = useUpdater();

  if (!visible || !info) return null;
  const version = info.latestVersion;
  const sizeHint = info.assetSize ? ` (${formatMegabytes(info.assetSize)})` : '';

  let content: React.ReactNode;
  switch (phase) {
    case 'downloading': {
      const percent = progressPercent(progress);
      content = (
        <span className="update-status" role="status" title={`Downloading clitab v${version}`}>
          <span>Downloading…</span>
          <span className="update-progress-track" aria-hidden="true">
            <span
              className="update-progress-fill"
              style={{ width: `${percent ?? 8}%` }}
            />
          </span>
          <span className="update-progress-label">
            {percent !== null
              ? `${percent}%`
              : progress
                ? formatMegabytes(progress.downloaded)
                : ''}
          </span>
        </span>
      );
      break;
    }
    case 'downloaded':
      content = (
        <button
          type="button"
          className="update-action"
          title={`Open the downloaded clitab v${version} installer, drag clitab into Applications, then relaunch`}
          {...pressHandlers(() => void openInstaller())}
        >
          Open installer
        </button>
      );
      break;
    case 'error':
      content = (
        <>
          <span className="update-status" title={error ?? undefined}>
            Update failed
          </span>
          <button
            type="button"
            className="update-action"
            title={error ?? undefined}
            {...pressHandlers(() =>
              void (info.downloadUrl ? startDownload() : openReleasePage())
            )}
          >
            Retry
          </button>
        </>
      );
      break;
    case 'available':
    default:
      if (info.downloadUrl) {
        content = (
          <button
            type="button"
            className="update-action"
            title={`Download clitab v${version}${sizeHint} and open its installer`}
            {...pressHandlers(() => void startDownload())}
          >
            <span className="update-dot" aria-hidden="true" />
            Update to v{version}
          </button>
        );
      } else {
        content = (
          <button
            type="button"
            className="update-action"
            title="Open the release page in your browser"
            {...pressHandlers(() => void openReleasePage())}
          >
            <span className="update-dot" aria-hidden="true" />
            New version v{version}
          </button>
        );
      }
      break;
  }

  return (
    <div
      className={`update-pill update-${phase}`}
      role={phase === 'error' ? 'alert' : undefined}
    >
      {content}
      {phase !== 'downloading' && (
        <button
          type="button"
          className="update-dismiss"
          aria-label="Dismiss update"
          title="Dismiss until the next version"
          {...pressHandlers(dismiss)}
        >
          ×
        </button>
      )}
    </div>
  );
};
