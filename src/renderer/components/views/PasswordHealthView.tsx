import { useState, useEffect, useCallback, useRef } from 'react';
import type {
  BreachCheckReport,
  DuplicateLoginGroup,
  HealthReport,
  ExpiringCredentialEntry,
} from '../../../shared/types';
import { useSettingsStore } from '../../stores/settingsStore';
import { useItemStore } from '../../stores/itemStore';
import { useFolderStore } from '../../stores/folderStore';
import { useUIStore } from '../../stores/uiStore';
import { useTranslation } from '../../i18n/useTranslation';
import ConfirmDialog from '../ui/ConfirmDialog';
import DuplicateMergeModal from '../health/DuplicateMergeModal';

interface PasswordHealthViewProps {
  onSelectItem?: (id: string) => void;
}

const SCORE_COLORS: Record<string, { bg: string; text: string; ring: string }> = {
  A: {
    bg: 'bg-emerald-100 dark:bg-emerald-900/40',
    text: 'text-emerald-700 dark:text-emerald-300',
    ring: 'ring-emerald-500',
  },
  B: {
    bg: 'bg-sky-100 dark:bg-sky-900/40',
    text: 'text-sky-700 dark:text-sky-300',
    ring: 'ring-sky-500',
  },
  C: {
    bg: 'bg-amber-100 dark:bg-amber-900/40',
    text: 'text-amber-700 dark:text-amber-300',
    ring: 'ring-amber-500',
  },
  D: {
    bg: 'bg-orange-100 dark:bg-orange-900/40',
    text: 'text-orange-700 dark:text-orange-300',
    ring: 'ring-orange-500',
  },
  F: {
    bg: 'bg-red-100 dark:bg-red-900/40',
    text: 'text-red-700 dark:text-red-300',
    ring: 'ring-red-500',
  },
};

const SCORE_LABELS: Record<string, string> = {
  A: 'health.score.excellent',
  B: 'health.score.good',
  C: 'health.score.fair',
  D: 'health.score.poor',
  F: 'health.score.critical',
};

const SCORE_ORDER: Record<string, number> = { A: 0, B: 1, C: 2, D: 3, F: 4 };

/**
 * Downgrade the displayed grade when compromised passwords were found:
 * at least D when any password is breached, F when over 20% are breached.
 */
function effectiveScoreFor(
  score: HealthReport['score'],
  breachReport: BreachCheckReport | null,
): HealthReport['score'] {
  if (!breachReport || breachReport.breachedCount === 0) return score;
  const ratio =
    breachReport.totalChecked > 0 ? breachReport.breachedCount / breachReport.totalChecked : 0;
  if (ratio > 0.2) return 'F';
  return (SCORE_ORDER[score] ?? 0) >= SCORE_ORDER.D ? score : 'D';
}

interface StatCardProps {
  label: string;
  value: number;
  icon: string;
  color: string;
  total?: number;
}

function StatCard({ label, value, icon, color, total }: StatCardProps) {
  return (
    <div className="notion-card flex items-center gap-3 p-4">
      <div
        className={`h-10 w-10 rounded-lg ${color} flex shrink-0 items-center justify-center text-lg`}
      >
        {icon}
      </div>
      <div className="min-w-0">
        <div className="text-xl font-semibold tabular-nums text-surface-900 dark:text-white">
          {value}
          {total !== undefined && (
            <span className="ml-1 text-sm font-normal text-surface-400 dark:text-surface-500">
              / {total}
            </span>
          )}
        </div>
        <div className="truncate text-xs text-surface-500 dark:text-surface-400">{label}</div>
      </div>
    </div>
  );
}

interface LoadingSkeletonProps {
  lines?: number;
}

function LoadingSkeleton({ lines = 4 }: LoadingSkeletonProps) {
  return (
    <div className="animate-pulse space-y-4 p-6">
      <div className="h-8 w-48 rounded bg-surface-200 dark:bg-surface-700" />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {[...Array(5)].map((_, i) => (
          <div key={i} className="h-24 rounded-lg bg-surface-200 dark:bg-surface-700" />
        ))}
      </div>
      {[...Array(lines)].map((_, i) => (
        <div key={i} className="h-20 rounded-lg bg-surface-200 dark:bg-surface-700" />
      ))}
    </div>
  );
}

const CHART_COLORS = ['#22c55e', '#ef4444', '#f59e0b', '#f97316'];

function formatCheckedAt(ts: number): string {
  if (!ts) return '-';
  return new Date(ts).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Label badge status kedaluwarsa untuk satu entry (v0.9.0 Fase 2). */
function expiryBadgeLabel(
  entry: ExpiringCredentialEntry,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (entry.daysRemaining < 0) {
    return t('health.expiry.expiredDaysAgo', { days: Math.abs(entry.daysRemaining) });
  }
  if (entry.daysRemaining === 0) {
    return t('health.expiry.expiresToday');
  }
  return t('health.expiry.expiresInDays', { days: entry.daysRemaining });
}

function Gobtn({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      className="notion-button-ghost h-7 shrink-0 gap-1 text-xs"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        className="h-3.5 w-3.5"
        fill="none"
        viewBox="0 0 24 24"
        stroke="currentColor"
        strokeWidth={2}
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
        />
      </svg>
      {t('health.goToItem')}
    </button>
  );
}

export default function PasswordHealthView({
  onSelectItem,
}: PasswordHealthViewProps): React.ReactElement {
  const [report, setReport] = useState<HealthReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [breachReport, setBreachReport] = useState<BreachCheckReport | null>(null);
  const [breachChecking, setBreachChecking] = useState(false);
  const [breachProgress, setBreachProgress] = useState<{ completed: number; total: number } | null>(
    null,
  );
  const [breachError, setBreachError] = useState<string | null>(null);
  const [showBreachConfirm, setShowBreachConfirm] = useState(false);
  const [mergeGroup, setMergeGroup] = useState<DuplicateLoginGroup | null>(null);
  const { settings } = useSettingsStore();
  const { t } = useTranslation();
  // useTranslation returns a new function per render; keep the latest in a ref
  // so callbacks/effects depending on translations do not re-run (and reload
  // the report) on every render.
  const tRef = useRef(t);
  tRef.current = t;

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await window.electron.health.analyze(settings.passwordHealthOldDays);
      if (!result.success)
        throw new Error(result.error || tRef.current('health.error.analyzeFailed'));
      setReport(result.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : tRef.current('health.error.analyzeFailed'));
    } finally {
      setLoading(false);
    }
  }, [settings.passwordHealthOldDays]);

  useEffect(() => {
    loadReport();
  }, [loadReport]);

  // v0.13.0 Fase 2: load the persisted HIBP breach cache on mount so the last
  // opt-in result (and its timestamp) is visible without running a new scan.
  useEffect(() => {
    let cancelled = false;
    const pending = window.electron.health.getCachedBreaches?.();
    if (!pending) return;
    pending
      .then((result) => {
        if (cancelled) return;
        if (result.success && result.data) {
          setBreachReport(result.data);
        }
      })
      .catch(() => {
        // Non-fatal: the card simply starts without cached results.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const goToItem = useCallback(
    (itemId: string) => {
      onSelectItem?.(itemId);
    },
    [onSelectItem],
  );

  // v0.15.0 Fase 3: after a duplicate merge, reload the health report and
  // refresh item/folder state so sidebar badges (trash, health) update too.
  const handleMerged = useCallback(() => {
    void loadReport();
    const itemState = useItemStore.getState();
    const { activeView, selectedTagId } = useUIStore.getState();
    if (activeView === 'favorites') {
      void itemState.loadFavorites();
    } else if (activeView === 'tag' && selectedTagId) {
      void itemState.loadItemsByTag(selectedTagId);
    } else if (itemState.currentFolderId) {
      void itemState.loadItems(itemState.currentFolderId);
    }
    void useFolderStore.getState().loadTree();
  }, [loadReport]);

  // SECURITY: Breach results are transient UI state only. Clear them on
  // unmount and when the OS lock-screen event signals a vault lock, and
  // always drop the main-process progress listener.
  useEffect(() => {
    const clearBreachState = () => {
      setBreachReport(null);
      setBreachError(null);
      setBreachProgress(null);
      setShowBreachConfirm(false);
    };
    window.addEventListener('power-monitor-lock-screen', clearBreachState as EventListener);
    return () => {
      window.removeEventListener('power-monitor-lock-screen', clearBreachState as EventListener);
      clearBreachState();
      window.electron.health.removeBreachProgressListener?.();
    };
  }, []);

  const clearCachedResults = useCallback(async () => {
    try {
      const result = await window.electron.health.clearCachedBreaches?.();
      if (!result) {
        setBreachReport(null);
        return;
      }
      if (!result.success) {
        setBreachError(result.error || tRef.current('health.breach.clearFailed'));
        return;
      }
      setBreachReport(null);
      setBreachError(null);
    } catch (err) {
      setBreachError(
        err instanceof Error ? err.message : tRef.current('health.breach.clearFailed'),
      );
    }
  }, []);

  const runBreachCheck = useCallback(async () => {
    setBreachChecking(true);
    setBreachError(null);
    setBreachReport(null);
    setBreachProgress(null);
    try {
      window.electron.health.onBreachProgress?.((progress) => {
        setBreachProgress(progress);
      });
      const result = await window.electron.health.checkBreaches();
      if (!result.success) {
        throw new Error(result.error || tRef.current('health.breach.errorFailed'));
      }
      setBreachReport(result.data);
    } catch (err) {
      setBreachError(
        err instanceof Error ? err.message : tRef.current('health.breach.errorFailed'),
      );
    } finally {
      window.electron.health.removeBreachProgressListener?.();
      setBreachChecking(false);
      setBreachProgress(null);
    }
  }, []);

  if (loading) {
    return <LoadingSkeleton />;
  }

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-6">
        <div className="text-4xl">⚠️</div>
        <p className="text-sm text-surface-500 dark:text-surface-400">{error}</p>
        <button className="notion-button-primary h-8 text-xs" onClick={loadReport}>
          {t('health.retry')}
        </button>
      </div>
    );
  }

  if (!report || report.total === 0) {
    return (
      <div className="notion-empty-state h-full">
        <div className="notion-empty-state-icon">🛡️</div>
        <p className="notion-empty-state-title">{t('health.empty.title')}</p>
        <p className="notion-empty-state-description">{t('health.empty.description')}</p>
      </div>
    );
  }

  // v0.8.0 Fase 2 (older main-process payloads may omit these fields).
  const insecureUrls = report.insecureUrls ?? [];
  const duplicateLogins = report.duplicateLogins ?? [];
  // v0.9.0 Fase 2 (older main-process payloads may omit this field).
  const expiringCredentials = report.expiringCredentials ?? {
    expiredCount: 0,
    expiringSoonCount: 0,
    entries: [],
  };
  const expiringTotal = expiringCredentials.expiredCount + expiringCredentials.expiringSoonCount;
  // v0.16.0 Fase 1 (older main-process payloads may omit this field).
  const dormantAccounts = report.dormantAccounts ?? [];
  const twoFactorCoverage = report.twoFactorCoverage ?? {
    totalLoginItems: 0,
    withTwoFactor: 0,
    withoutTwoFactor: 0,
    coveragePercent: 100,
    favoritesWithoutTwoFactor: [],
  };

  const weakPct = Math.round((report.weak / report.total) * 100);
  const strongPct = Math.round((report.strong / report.total) * 100);
  const reusedPct = Math.round((report.reused / report.total) * 100);
  const oldPct = Math.round((report.old / report.total) * 100);

  const segments = [
    { pct: strongPct, color: CHART_COLORS[0], label: 'Strong' },
    { pct: weakPct, color: CHART_COLORS[1], label: 'Weak' },
    { pct: reusedPct, color: CHART_COLORS[2], label: 'Reused' },
    { pct: oldPct, color: CHART_COLORS[3], label: 'Outdated' },
  ].filter((s) => s.pct > 0);

  const ringR = 40;
  const ringC = 2 * Math.PI * ringR;

  const effectiveScore = effectiveScoreFor(report.score, breachReport);
  const effectiveColor = SCORE_COLORS[effectiveScore];
  const gradeAdjusted = effectiveScore !== report.score;
  const breachProgressPct =
    breachProgress && breachProgress.total > 0
      ? Math.round((breachProgress.completed / breachProgress.total) * 100)
      : 0;

  return (
    <div className="notion-scrollbar space-y-6 overflow-y-auto p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold text-surface-900 dark:text-white">
          {t('health.heading')}
        </h1>
        <button className="notion-button-ghost h-8 gap-1.5 text-xs" onClick={loadReport}>
          <svg
            xmlns="http://www.w3.org/2000/svg"
            className="h-3.5 w-3.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            strokeWidth={2}
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
            />
          </svg>
          {t('health.refresh')}
        </button>
      </div>

      <div className="notion-card space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium text-surface-700 dark:text-surface-300">
              {t('health.breach.title')}
            </h3>
            <p className="mt-1 text-xs text-surface-500 dark:text-surface-400">
              {t('health.breach.description')}
            </p>
          </div>
          <button
            type="button"
            className="notion-button-primary h-8 shrink-0 text-xs disabled:opacity-50"
            disabled={breachChecking}
            onClick={() => setShowBreachConfirm(true)}
          >
            {t('health.breach.checkButton')}
          </button>
        </div>

        {breachChecking && (
          <div className="space-y-1.5">
            <p className="text-xs text-surface-500 dark:text-surface-400">
              {t('health.breach.checking', {
                completed: breachProgress?.completed ?? 0,
                total: breachProgress?.total ?? 0,
              })}
            </p>
            <div className="h-2 overflow-hidden rounded-full bg-surface-200 dark:bg-surface-700">
              <div
                className="h-full rounded-full bg-red-500 transition-all duration-300"
                style={{ width: `${breachProgressPct}%` }}
              />
            </div>
          </div>
        )}

        {breachError && (
          <div className="rounded-lg bg-amber-100 px-3 py-2 text-xs text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
            {breachError === 'NETWORK_UNAVAILABLE' ? t('health.breach.offline') : breachError}
          </div>
        )}

        {breachReport && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-surface-500 dark:text-surface-400">
                {t('health.breach.cachedNote')}
              </p>
              <div className="flex items-center gap-2">
                <span className="text-xs text-surface-400 dark:text-surface-500">
                  {t('health.breach.cachedAt', { time: formatCheckedAt(breachReport.checkedAt) })}
                </span>
                <button
                  type="button"
                  className="notion-button-ghost h-7 shrink-0 text-xs disabled:opacity-50"
                  disabled={breachChecking}
                  onClick={() => void clearCachedResults()}
                >
                  {t('health.breach.clearButton')}
                </button>
              </div>
            </div>
            {breachReport.failedCount > 0 && (
              <div className="rounded-lg bg-amber-100 px-3 py-2 text-xs text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                {t('health.breach.partialFailed', { count: breachReport.failedCount })}
              </div>
            )}
            {breachReport.breachedCount === 0 ? (
              <p className="text-xs text-emerald-600 dark:text-emerald-400">
                {t('health.breach.noneFound', { count: breachReport.totalChecked })}
              </p>
            ) : (
              <div className="space-y-1">
                {breachReport.breachedItems.map((entry) => (
                  <div
                    key={entry.itemId}
                    className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-surface-50 dark:hover:bg-surface-800/50"
                    onClick={() => goToItem(entry.itemId)}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm text-surface-900 dark:text-white">
                        {entry.title}
                      </div>
                      <div className="text-xs text-red-500">
                        {t('health.breach.foundInBreaches', {
                          count: entry.breachCount.toLocaleString(),
                        })}
                      </div>
                    </div>
                    <Gobtn onClick={() => goToItem(entry.itemId)} />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className={`notion-card flex items-center gap-6 p-6 ${effectiveColor.bg}`}>
        <div
          className={`h-20 w-20 rounded-full ring-4 ${effectiveColor.ring} flex shrink-0 items-center justify-center`}
        >
          <span className={`text-3xl font-bold ${effectiveColor.text}`}>{effectiveScore}</span>
        </div>
        <div>
          <div className={`text-lg font-semibold ${effectiveColor.text}`}>
            {t(SCORE_LABELS[effectiveScore])}
          </div>
          <p className="mt-1 text-sm text-surface-500 dark:text-surface-400">
            {t('health.analyzed', { count: report.total })}
          </p>
          {gradeAdjusted && (
            <p className="mt-1 text-xs font-medium text-red-600 dark:text-red-400">
              {t('health.breach.gradeAdjusted')}
            </p>
          )}
        </div>
      </div>

      <div
        className={`grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 ${breachReport ? 'xl:grid-cols-6' : 'xl:grid-cols-5'}`}
      >
        <StatCard
          label={t('health.totalPasswords')}
          value={report.total}
          icon="🔐"
          color="bg-surface-100 dark:bg-surface-800"
        />
        <StatCard
          label={t('health.strong')}
          value={report.strong}
          icon="✅"
          color="bg-emerald-100 dark:bg-emerald-900/40"
          total={report.total}
        />
        <StatCard
          label={t('health.weak')}
          value={report.weak}
          icon="⚠️"
          color="bg-red-100 dark:bg-red-900/40"
          total={report.total}
        />
        <StatCard
          label={t('health.reused')}
          value={report.reused}
          icon="♻️"
          color="bg-amber-100 dark:bg-amber-900/40"
        />
        <StatCard
          label={t('health.outdated')}
          value={report.old}
          icon="📅"
          color="bg-orange-100 dark:bg-orange-900/40"
          total={report.total}
        />
        {breachReport && (
          <StatCard
            label={t('health.breach.compromised')}
            value={breachReport.breachedCount}
            icon="🚨"
            color="bg-red-100 dark:bg-red-900/40"
            total={breachReport.totalChecked}
          />
        )}
      </div>

      {/* Vault Hygiene summary (v0.8.0 Fase 2) */}
      <div className="notion-card space-y-3 p-4">
        <h3 className="text-sm font-medium text-surface-700 dark:text-surface-300">
          {t('health.hygiene.title')}
        </h3>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <div className="mb-1 flex items-center justify-between text-xs text-surface-500 dark:text-surface-400">
              <span>{t('health.twoFactor.coverage')}</span>
              <span className="font-semibold text-surface-900 dark:text-white">
                {twoFactorCoverage.coveragePercent}%
              </span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-surface-200 dark:bg-surface-700">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all duration-500"
                style={{ width: `${twoFactorCoverage.coveragePercent}%` }}
              />
            </div>
            <p className="mt-1 text-xs text-surface-400 dark:text-surface-500">
              {t('health.twoFactor.coverageDetail', {
                withTwoFactor: twoFactorCoverage.withTwoFactor,
                totalLoginItems: twoFactorCoverage.totalLoginItems,
              })}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-red-100 text-lg dark:bg-red-900/40">
              🔓
            </div>
            <div>
              <div className="text-xl font-semibold tabular-nums text-surface-900 dark:text-white">
                {insecureUrls.length}
              </div>
              <div className="text-xs text-surface-500 dark:text-surface-400">
                {t('health.insecureUrls.count', { count: insecureUrls.length })}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-amber-100 text-lg dark:bg-amber-900/40">
              👥
            </div>
            <div>
              <div className="text-xl font-semibold tabular-nums text-surface-900 dark:text-white">
                {duplicateLogins.length}
              </div>
              <div className="text-xs text-surface-500 dark:text-surface-400">
                {t('health.duplicateLogins.count')}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <div
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-lg ${
                expiringCredentials.expiredCount > 0
                  ? 'bg-red-100 dark:bg-red-900/40'
                  : expiringCredentials.expiringSoonCount > 0
                    ? 'bg-amber-100 dark:bg-amber-900/40'
                    : 'bg-surface-100 dark:bg-surface-800'
              }`}
            >
              ⏰
            </div>
            <div>
              <div
                className={`text-xl font-semibold tabular-nums ${
                  expiringCredentials.expiredCount > 0
                    ? 'text-red-600 dark:text-red-400'
                    : expiringCredentials.expiringSoonCount > 0
                      ? 'text-amber-600 dark:text-amber-400'
                      : 'text-surface-900 dark:text-white'
                }`}
              >
                {expiringTotal}
              </div>
              <div className="text-xs text-surface-500 dark:text-surface-400">
                {t('health.expiry.count')}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-5">
        {/* Progress bars */}
        <div className="notion-card space-y-3 p-4 md:col-span-3">
          <h3 className="text-sm font-medium text-surface-700 dark:text-surface-300">
            {t('health.overview')}
          </h3>
          <ProgressBar label={t('health.strong')} pct={strongPct} color="bg-emerald-500" />
          <ProgressBar label={t('health.weak')} pct={weakPct} color="bg-red-500" />
          <ProgressBar label={t('health.reused')} pct={reusedPct} color="bg-amber-500" />
          <ProgressBar label={t('health.outdated')} pct={oldPct} color="bg-orange-500" />
        </div>

        {/* Donut chart */}
        <div className="notion-card flex flex-col items-center justify-center gap-3 p-4 md:col-span-2">
          <h3 className="self-start text-sm font-medium text-surface-700 dark:text-surface-300">
            {t('health.distribution')}
          </h3>
          <svg viewBox="0 0 100 100" className="h-28 w-28">
            <circle
              cx="50"
              cy="50"
              r={ringR}
              fill="none"
              stroke="currentColor"
              className="text-surface-200 dark:text-surface-700"
              strokeWidth="10"
            />
            {buildRings(50, 50, ringR, 10, segments, ringC)}
          </svg>
          <div className="flex flex-wrap justify-center gap-x-4 gap-y-1">
            {segments.map((seg) => (
              <div
                key={seg.label}
                className="flex items-center gap-1.5 text-xs text-surface-500 dark:text-surface-400"
              >
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: seg.color }}
                />
                {seg.label} {seg.pct}%
              </div>
            ))}
          </div>
        </div>
      </div>

      {report.weakPasswords.length > 0 && (
        <div className="notion-card p-4">
          <h3 className="mb-3 text-sm font-medium text-surface-700 dark:text-surface-300">
            {t('health.weakPasswords', { count: report.weakPasswords.length })}
          </h3>
          <div className="space-y-1">
            {report.weakPasswords.map((wp) => (
              <div
                key={wp.itemId}
                className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-surface-50 dark:hover:bg-surface-800/50"
                onClick={() => goToItem(wp.itemId)}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-surface-900 dark:text-white">
                    {wp.title}
                  </div>
                  <div className="text-xs text-surface-400 dark:text-surface-500">
                    {wp.reasonCode ? t(`health.weakReason.${wp.reasonCode}`) : wp.reason}
                  </div>
                </div>
                <Gobtn onClick={() => goToItem(wp.itemId)} />
              </div>
            ))}
          </div>
        </div>
      )}

      {report.reusedPasswords.length > 0 && (
        <div className="notion-card p-4">
          <h3 className="mb-3 text-sm font-medium text-surface-700 dark:text-surface-300">
            {t('health.reusedPasswords', { count: report.reusedPasswords.length })}
          </h3>
          <div className="space-y-3">
            {report.reusedPasswords.map((rp) => (
              <div
                key={rp.hash}
                className="rounded px-2 py-1.5 hover:bg-surface-50 dark:hover:bg-surface-800/50"
              >
                <div className="mb-1 flex items-center gap-2">
                  <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
                    {t('health.usedInItems', { count: rp.count })}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {rp.items.map((rpItem) => (
                    <span
                      key={rpItem.itemId}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded bg-surface-100 px-2 py-0.5 text-xs text-surface-600 transition-colors hover:bg-surface-200 dark:bg-surface-800 dark:text-surface-400 dark:hover:bg-surface-700"
                      onClick={() => goToItem(rpItem.itemId)}
                    >
                      {rpItem.title}
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-3 w-3 opacity-50"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                        />
                      </svg>
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {report.oldPasswords.length > 0 && (
        <div className="notion-card p-4">
          <h3 className="mb-3 text-sm font-medium text-surface-700 dark:text-surface-300">
            {t('health.outdatedPasswords', { count: report.oldPasswords.length })}
          </h3>
          <div className="space-y-1">
            {report.oldPasswords.map((op) => (
              <div
                key={op.itemId}
                className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-surface-50 dark:hover:bg-surface-800/50"
                onClick={() => goToItem(op.itemId)}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-surface-900 dark:text-white">
                    {op.title}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="shrink-0 text-xs text-surface-400 dark:text-surface-500">
                    {t('health.daysAgo', { days: op.daysSinceChange })}
                  </span>
                  <Gobtn onClick={() => goToItem(op.itemId)} />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {insecureUrls.length > 0 && (
        <div className="notion-card p-4">
          <h3 className="mb-3 text-sm font-medium text-surface-700 dark:text-surface-300">
            {t('health.insecureUrls.title')} ({insecureUrls.length})
          </h3>
          <div className="space-y-1">
            {insecureUrls.map((entry) => (
              <div
                key={entry.itemId}
                className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-surface-50 dark:hover:bg-surface-800/50"
                onClick={() => goToItem(entry.itemId)}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-surface-900 dark:text-white">
                    {entry.title}
                  </div>
                  <div className="truncate text-xs text-red-500">{entry.url}</div>
                </div>
                <Gobtn onClick={() => goToItem(entry.itemId)} />
              </div>
            ))}
          </div>
        </div>
      )}

      {duplicateLogins.length > 0 && (
        <div className="notion-card p-4">
          <h3 className="mb-3 text-sm font-medium text-surface-700 dark:text-surface-300">
            {t('health.duplicateLogins.title', { count: duplicateLogins.length })}
          </h3>
          <div className="space-y-3">
            {duplicateLogins.map((group) => (
              <div key={group.key} className="rounded px-2 py-1.5">
                <div className="mb-1 flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-amber-600 dark:text-amber-400">
                    {group.domain} · {group.username}
                  </span>
                  <span className="text-xs text-surface-400 dark:text-surface-500">
                    {t('health.duplicateLogins.sameAccount', { count: group.count })}
                  </span>
                  <button
                    type="button"
                    className="notion-button-ghost ml-auto h-7 shrink-0 text-xs"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMergeGroup(group);
                    }}
                  >
                    {t('health.duplicateMerge.merge')}
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {group.items.map((dupItem) => (
                    <span
                      key={dupItem.itemId}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded bg-surface-100 px-2 py-0.5 text-xs text-surface-600 transition-colors hover:bg-surface-200 dark:bg-surface-800 dark:text-surface-400 dark:hover:bg-surface-700"
                      onClick={() => goToItem(dupItem.itemId)}
                    >
                      {dupItem.title}
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        className="h-3 w-3 opacity-50"
                        fill="none"
                        viewBox="0 0 24 24"
                        stroke="currentColor"
                        strokeWidth={2}
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                        />
                      </svg>
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="notion-card p-4">
        <h3 className="mb-3 text-sm font-medium text-surface-700 dark:text-surface-300">
          {t('health.twoFactor.title')}
        </h3>
        {twoFactorCoverage.favoritesWithoutTwoFactor.length > 0 ? (
          <div className="space-y-1">
            {twoFactorCoverage.favoritesWithoutTwoFactor.map((entry) => (
              <div
                key={entry.itemId}
                className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-surface-50 dark:hover:bg-surface-800/50"
                onClick={() => goToItem(entry.itemId)}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-surface-900 dark:text-white">
                    {entry.title}
                  </div>
                  {entry.url && (
                    <div className="truncate text-xs text-surface-400 dark:text-surface-500">
                      {entry.url}
                    </div>
                  )}
                </div>
                <Gobtn onClick={() => goToItem(entry.itemId)} />
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-emerald-600 dark:text-emerald-400">
            {t('health.twoFactor.allFavoritesProtected')}
          </p>
        )}
      </div>

      {expiringCredentials.entries.length > 0 && (
        <div className="notion-card p-4">
          <h3 className="mb-3 text-sm font-medium text-surface-700 dark:text-surface-300">
            {t('health.expiry.title')}
          </h3>
          <div className="space-y-1">
            {expiringCredentials.entries.map((entry) => (
              <div
                key={`${entry.itemId}:${entry.fieldLabel}:${entry.expiresOn}`}
                className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-surface-50 dark:hover:bg-surface-800/50"
                onClick={() => goToItem(entry.itemId)}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-surface-900 dark:text-white">
                    {entry.title}
                  </div>
                  <div className="truncate text-xs text-surface-400 dark:text-surface-500">
                    {entry.fieldLabel} · {entry.expiresOn}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span
                    className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
                      entry.status === 'expired'
                        ? 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
                        : 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300'
                    }`}
                  >
                    {expiryBadgeLabel(entry, t)}
                  </span>
                  <Gobtn onClick={() => goToItem(entry.itemId)} />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {dormantAccounts.length > 0 && (
        <div className="notion-card p-4">
          <h3 className="mb-1 text-sm font-medium text-surface-700 dark:text-surface-300">
            {t('health.dormant.title')} ({dormantAccounts.length})
          </h3>
          <p className="mb-3 text-xs text-surface-400 dark:text-surface-500">
            {t('health.dormant.description', { days: settings.dormantAccountDays })}
          </p>
          <div className="space-y-1">
            {dormantAccounts.map((entry) => (
              <div
                key={entry.itemId}
                className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 hover:bg-surface-50 dark:hover:bg-surface-800/50"
                onClick={() => goToItem(entry.itemId)}
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-surface-900 dark:text-white">
                    {entry.title}
                  </div>
                  <div className="truncate text-xs text-surface-400 dark:text-surface-500">
                    {entry.username || entry.url || ''}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="shrink-0 rounded-full bg-surface-100 px-2 py-0.5 text-xs font-medium text-surface-600 dark:bg-surface-800 dark:text-surface-300">
                    {entry.lastUsedAt === null
                      ? t('health.dormant.neverUsed', { days: entry.daysInactive })
                      : t('health.dormant.lastUsedDaysAgo', { days: entry.daysInactive })}
                  </span>
                  <Gobtn onClick={() => goToItem(entry.itemId)} />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {mergeGroup && (
        <DuplicateMergeModal
          isOpen
          itemIds={mergeGroup.items.map((item) => item.itemId)}
          onClose={() => setMergeGroup(null)}
          onMerged={handleMerged}
        />
      )}

      <ConfirmDialog
        isOpen={showBreachConfirm}
        title={t('health.breach.confirmTitle')}
        message={t('health.breach.confirmMessage')}
        confirmLabel={t('health.breach.confirmButton')}
        cancelLabel={t('item.cancel')}
        variant="primary"
        onConfirm={() => {
          void runBreachCheck();
        }}
        onCancel={() => setShowBreachConfirm(false)}
      />
    </div>
  );
}

function ProgressBar({ label, pct, color }: { label: string; pct: number; color: string }) {
  return (
    <div>
      <div className="mb-1 flex justify-between text-xs text-surface-500 dark:text-surface-400">
        <span>{label}</span>
        <span>{pct}%</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-surface-200 dark:bg-surface-700">
        <div
          className={`h-full rounded-full transition-all duration-500 ${color}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

interface RingSegment {
  pct: number;
  color: string;
  label: string;
}

function buildRings(
  cx: number,
  cy: number,
  r: number,
  sw: number,
  segments: RingSegment[],
  circumference: number,
): React.ReactNode[] {
  let offset = 0;
  return segments.map((seg) => {
    const dashLen = (seg.pct / 100) * circumference;
    const elem = (
      <circle
        key={seg.label}
        cx={cx}
        cy={cy}
        r={r}
        fill="none"
        stroke={seg.color}
        strokeWidth={sw}
        strokeDasharray={`${dashLen} ${circumference - dashLen}`}
        strokeDashoffset={-offset}
        strokeLinecap="butt"
        style={{ transform: `rotate(-90deg)`, transformOrigin: `${cx}px ${cy}px` }}
      />
    );
    offset += dashLen;
    return elem;
  });
}
