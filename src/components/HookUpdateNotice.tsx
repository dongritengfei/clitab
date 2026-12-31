import React, { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { AgentHookStatus, HookCheckReport, HookIssue } from '../types';

/** Let startup (window setup, tab restore) settle before the silent check. */
const CHECK_DELAY_MS = 1500;
const COPIED_RESET_MS = 2000;

const ISSUE_LABELS: Record<string, string> = {
  missing: 'not configured',
  outdated: 'outdated command',
  duplicate: 'duplicate hooks',
  matcher: 'wrong matcher',
  invalid: 'invalid settings',
};

function describeIssue(issue: HookIssue): string {
  if (issue.event === 'settings') {
    const detail = issue.detail ? `: ${issue.detail}` : '';
    return `settings.json could not be parsed${detail}`;
  }
  return `${issue.event} — ${ISSUE_LABELS[issue.kind] ?? issue.kind}`;
}

/* Same WKWebView tap-to-click workaround as UpdatePill: primary actions fire
   on left-button mousedown; onClick stays for keyboard activation. */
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
 * Startup hook-config check: the backend compares ~/.claude/settings.json and
 * ~/.qoder/settings.json with the current OSC 7777 requirements. When an
 * installed agent's hooks are missing or outdated, a modal offers a prompt to
 * paste into that agent and a Copy button. Dismissal lasts for this launch
 * only, so an unfixed config is surfaced again next time.
 */
export const HookUpdateNotice: React.FC = () => {
  const [agents, setAgents] = useState<AgentHookStatus[]>([]);
  const [activeAgent, setActiveAgent] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const resetTimer = useRef<number | null>(null);

  useEffect(() => {
    let disposed = false;
    const timer = window.setTimeout(() => {
      invoke<HookCheckReport>('check_hooks')
        .then((report) => {
          if (disposed) return;
          const outdated = report.agents.filter((agent) => !agent.ok);
          setAgents(outdated);
          setActiveAgent(outdated[0]?.agent ?? null);
        })
        .catch(() => {
          /* background check: failures must never disturb the terminal */
        });
    }, CHECK_DELAY_MS);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    setCopyState('idle');
  }, [activeAgent]);

  useEffect(() => {
    return () => {
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    };
  }, []);

  const open = !dismissed && agents.length > 0;
  const active = agents.find((agent) => agent.agent === activeAgent) ?? agents[0] ?? null;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDismissed(true);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const copyPrompt = useCallback(async () => {
    if (!active) return;
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    try {
      await invoke('copy_text', { text: active.prompt });
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
    resetTimer.current = window.setTimeout(() => {
      resetTimer.current = null;
      setCopyState('idle');
    }, COPIED_RESET_MS);
  }, [active]);

  if (!open || !active) return null;

  return (
    <div
      className="hook-overlay"
      onMouseDown={(event) => {
        if (event.button === 0 && event.target === event.currentTarget) setDismissed(true);
      }}
    >
      <div
        className="hook-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="hook-dialog-title"
      >
        <div className="hook-dialog-header">
          <h2 id="hook-dialog-title">Update clitab hooks</h2>
          <button
            type="button"
            className="hook-dialog-close"
            aria-label="Close"
            {...pressHandlers(() => setDismissed(true))}
          >
            ×
          </button>
        </div>
        <div className="hook-dialog-body">
          <p className="hook-dialog-lead">
            {active.label}&rsquo;s hooks in <code>{active.settingsPath}</code> are missing or
            out of date with this clitab version. Copy the prompt below and paste it into{' '}
            {active.label} running in a clitab tab — it will update the hooks for you. Restart{' '}
            {active.label} afterwards.
          </p>
          {agents.length > 1 && (
            <div className="hook-agent-tabs" role="tablist" aria-label="Agent">
              {agents.map((agent) => (
                <button
                  key={agent.agent}
                  type="button"
                  role="tab"
                  aria-selected={agent.agent === active.agent}
                  className={`hook-agent-tab${agent.agent === active.agent ? ' active' : ''}`}
                  {...pressHandlers(() => setActiveAgent(agent.agent))}
                >
                  {agent.label}
                </button>
              ))}
            </div>
          )}
          <ul className="hook-issues" aria-label="Hook issues">
            {active.issues.map((issue, index) => (
              <li key={`${issue.event}-${issue.kind}-${index}`}>{describeIssue(issue)}</li>
            ))}
          </ul>
          <pre className="hook-prompt" tabIndex={0}>
            {active.prompt}
          </pre>
        </div>
        <div className="hook-dialog-footer">
          <button
            type="button"
            className="hook-btn hook-btn-secondary"
            {...pressHandlers(() => setDismissed(true))}
          >
            Close
          </button>
          <button
            type="button"
            className={`hook-btn hook-btn-primary${copyState === 'copied' ? ' copied' : ''}`}
            {...pressHandlers(() => void copyPrompt())}
          >
            {copyState === 'copied'
              ? 'Copied'
              : copyState === 'error'
                ? 'Copy failed — try again'
                : 'Copy prompt'}
          </button>
        </div>
      </div>
    </div>
  );
};
