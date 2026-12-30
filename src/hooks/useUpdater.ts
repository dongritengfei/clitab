import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { loadString, saveString } from '../lib/prefs';
import type {
  MenuShortcutPayload,
  UpdateInfo,
  UpdateProgressPayload,
} from '../types';

/** Dismissed release version: hides the top-right pill until a newer release
 * appears (persisted like every other UI preference). */
const DISMISSED_KEY = 'clitab.dismissedUpdateVersion';

/** Let startup (window setup, tab restore) settle before the silent check. */
const AUTO_CHECK_DELAY_MS = 1500;

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface UpdaterState {
  phase: UpdatePhase;
  info: UpdateInfo | null;
  progress: UpdateProgressPayload | null;
  error: string | null;
  /** Whether the top-right update pill should be on screen. */
  visible: boolean;
  dismiss: () => void;
  startDownload: () => Promise<void>;
  openInstaller: () => Promise<void>;
  openReleasePage: () => Promise<void>;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * App-level update lifecycle: silent check at launch, Check for Updates menu
 * item (with result dialogs), in-app download with progress, then opening the
 * downloaded DMG. The backend owns the release info and file path; this hook
 * only mirrors the phase for the pill.
 */
export function useUpdater(): UpdaterState {
  const [phase, setPhase] = useState<UpdatePhase>('idle');
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [progress, setProgress] = useState<UpdateProgressPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(() => loadString(DISMISSED_KEY));

  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const infoRef = useRef(info);
  infoRef.current = info;

  const startDownload = useCallback(async () => {
    const current = infoRef.current;
    if (!current || !current.downloadUrl) return;
    if (phaseRef.current === 'downloading') return;
    setPhase('downloading');
    setProgress({ downloaded: 0, total: current.assetSize, done: false });
    setError(null);
    try {
      await invoke<string>('download_update');
      setProgress(null);
      setPhase('downloaded');
      // Open the DMG right away so the drag-to-Applications window is ready.
      await invoke('open_update_installer').catch(() => {
        /* the pill's Open installer button retries this */
      });
    } catch (err) {
      setProgress(null);
      setError(messageOf(err));
      setPhase('error');
    }
  }, []);

  const openInstaller = useCallback(async () => {
    try {
      await invoke('open_update_installer');
    } catch (err) {
      setError(messageOf(err));
      setPhase('error');
    }
  }, []);

  const openReleasePage = useCallback(async () => {
    const url = infoRef.current?.releaseUrl;
    if (!url) return;
    try {
      await invoke('open_terminal_link', { target: url });
    } catch (err) {
      setError(messageOf(err));
      setPhase('error');
    }
  }, []);

  const dismiss = useCallback(() => {
    const version = infoRef.current?.latestVersion;
    if (version) {
      setDismissed(version);
      saveString(DISMISSED_KEY, version);
    }
    if (phaseRef.current !== 'downloading') setPhase('idle');
  }, []);

  const runCheck = useCallback(
    async (manual: boolean) => {
      const previousPhase = phaseRef.current;
      if (previousPhase === 'downloading') {
        if (manual) {
          const { message } = await import('@tauri-apps/plugin-dialog');
          await message('An update download is already in progress.', {
            title: 'Check for Updates',
            kind: 'info',
          });
        }
        return;
      }
      const wasDownloaded = previousPhase === 'downloaded';
      if (!wasDownloaded) setPhase('checking');
      try {
        const previousVersion = infoRef.current?.latestVersion;
        const result = await invoke<UpdateInfo>('check_for_update');
        // Update the ref synchronously: the manual-check dialog below may
        // call startDownload before React commits this render.
        infoRef.current = result;
        setInfo(result);
        if (result.available) {
          // Keep the finished download only while it is still the newest release.
          if (wasDownloaded && result.latestVersion === previousVersion) {
            setPhase('downloaded');
          } else {
            setPhase('available');
          }
          if (manual) {
            // A manual check overrides an earlier dismissal.
            setDismissed(null);
            const { ask } = await import('@tauri-apps/plugin-dialog');
            const hasInstaller = result.downloadUrl !== null;
            const confirmed = await ask(
              hasInstaller
                ? `clitab ${result.latestVersion} is available (you have ${result.currentVersion}). Download the installer and open it?`
                : `clitab ${result.latestVersion} is available (you have ${result.currentVersion}). Open the release page?`,
              { title: 'Update available', kind: 'info' }
            );
            if (confirmed) {
              if (hasInstaller) await startDownload();
              else await openReleasePage();
            }
          }
        } else {
          setPhase('idle');
          if (manual) {
            const { message } = await import('@tauri-apps/plugin-dialog');
            await message(`You're up to date on clitab ${result.currentVersion}.`, {
              title: 'Check for Updates',
              kind: 'info',
            });
          }
        }
      } catch (err) {
        if (manual) {
          const { message } = await import('@tauri-apps/plugin-dialog');
          await message(`Could not check for updates: ${messageOf(err)}`, {
            title: 'Check for Updates',
            kind: 'error',
          });
        }
        if (!wasDownloaded && phaseRef.current === 'checking') setPhase('idle');
      }
    },
    [startDownload, openReleasePage]
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void runCheck(false);
    }, AUTO_CHECK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [runCheck]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    listen<UpdateProgressPayload>('update-download-progress', ({ payload }) => {
      if (phaseRef.current === 'downloading') setProgress(payload);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    listen<MenuShortcutPayload>('menu-shortcut', ({ payload }) => {
      if (payload.id === 'check-updates') void runCheck(true);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [runCheck]);

  const visible =
    info !== null &&
    (phase === 'available' ||
      phase === 'downloading' ||
      phase === 'downloaded' ||
      phase === 'error') &&
    dismissed !== info.latestVersion;

  return {
    phase,
    info,
    progress,
    error,
    visible,
    dismiss,
    startDownload,
    openInstaller,
    openReleasePage,
  };
}
