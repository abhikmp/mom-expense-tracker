import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Eye, EyeSlash, Warning } from '@phosphor-icons/react';
import { formatRupees } from '../domain/money';
import type { BackupPayload, BankAccount } from '../domain/types';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Shared accessible modal dialog shell with focus trapping, opener focus restoration,
 * backdrop click, and Escape-key dismissal.
 */
export function DialogShell({
  title,
  onCancel,
  children,
}: {
  title: string;
  onCancel: () => void;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    openerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) {
      const firstFocusable = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      firstFocusable?.focus();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCancelRef.current();
        return;
      }

      if (event.key === 'Tab' && panel) {
        const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
        if (focusables.length === 0) return;

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;

        if (event.shiftKey) {
          if (active === first || !panel.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !panel.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      const opener = openerRef.current;
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  return (
    <div
      className="overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onCancel();
        }
      }}
    >
      <div className="dialog-panel" ref={panelRef}>
        <h2 className="section-title" style={{ margin: '0 0 14px' }}>
          {title}
        </h2>
        {children}
      </div>
    </div>
  );
}

export interface ArchiveConfirmDialogProps {
  account: BankAccount | null;
  balancePaise: number;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Confirmation modal shown when archiving a bank account that still holds a non-zero balance.
 */
export function ArchiveConfirmDialog({
  account,
  balancePaise,
  onConfirm,
  onCancel,
}: ArchiveConfirmDialogProps) {
  if (!account) return null;

  return (
    <DialogShell title="Archive Account With Balance?" onCancel={onCancel}>
      <div className="banner banner-warning" style={{ marginBottom: '16px' }}>
        <div className="banner-copy">
          <Warning size={18} aria-hidden="true" />
          <span>
            <strong>{account.name}</strong> still has{' '}
            <strong className="num">{formatRupees(balancePaise)}</strong> remaining. Archiving
            hides it from Home &amp; Total Balance.
          </span>
        </div>
      </div>
      <div className="row-between">
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" onClick={onConfirm}>
          Archive Anyway
        </button>
      </div>
    </DialogShell>
  );
}

export interface RestoreConfirmDialogProps {
  payload: BackupPayload | null;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Confirmation modal summarizing a validated JSON backup before replacing on-device data.
 */
export function RestoreConfirmDialog({
  payload,
  onConfirm,
  onCancel,
}: RestoreConfirmDialogProps) {
  if (!payload) return null;
  const visibleAccountCount = payload.accounts.filter((a) => !a.deleted).length;

  return (
    <DialogShell title="Restore Backup?" onCancel={onCancel}>
      <p style={{ margin: '0 0 12px', color: 'var(--color-muted-foreground)' }}>
        Replace on-device data with:
      </p>
      <div
        className="card"
        style={{
          background: 'var(--color-background)',
          marginBottom: '16px',
          padding: '12px 14px',
        }}
      >
        <div className="num" style={{ fontSize: '15px', fontWeight: 600 }}>
          {visibleAccountCount} Accounts · {payload.categories.length} Categories ·{' '}
          {payload.transactions.length} Entries
        </div>
      </div>
      <div className="row-between">
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-danger-fill" onClick={onConfirm}>
          Restore Now
        </button>
      </div>
    </DialogShell>
  );
}

export interface DeleteAccountConfirmDialogProps {
  account: BankAccount | null;
  balancePaise: number;
  submitting?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Confirmation modal shown before soft-deleting an archived bank account while preserving its transactions.
 */
export function DeleteAccountConfirmDialog({
  account,
  balancePaise,
  submitting = false,
  onConfirm,
  onCancel,
}: DeleteAccountConfirmDialogProps) {
  if (!account) return null;

  return (
    <DialogShell
      title="Delete Archived Account?"
      onCancel={() => {
        if (!submitting) onCancel();
      }}
    >
      {balancePaise !== 0 && (
        <div className="banner banner-warning" style={{ marginBottom: '14px' }}>
          <div className="banner-copy">
            <Warning size={18} aria-hidden="true" />
            <span>
              <strong>{account.name}</strong> still has{' '}
              <strong className="num">{formatRupees(balancePaise)}</strong> remaining.
            </span>
          </div>
        </div>
      )}
      <p style={{ margin: '0 0 16px', color: 'var(--color-muted-foreground)', fontSize: '14px' }}>
        Remove <strong style={{ color: 'var(--color-foreground)' }}>{account.name}</strong> from
        Manage &amp; Settings? Its historical transactions stay intact and will show a{' '}
        <strong style={{ color: 'var(--color-foreground)' }}>Deleted Acct</strong> tag.
      </p>
      <div className="row-between">
        <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={submitting}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-danger-fill"
          onClick={onConfirm}
          disabled={submitting}
        >
          Delete Account
        </button>
      </div>
    </DialogShell>
  );
}

export interface ClearDataConfirmDialogProps {
  open: boolean;
  hasPin: boolean;
  isLocked: boolean;
  accountCount: number;
  transactionCount: number;
  masterCooldownUntil: number;
  onConfirm: (masterPassword?: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  onCancel: () => void;
}

function ClearDataForm({
  hasPin,
  isLocked,
  accountCount,
  transactionCount,
  masterCooldownUntil,
  onConfirm,
  onCancel,
}: Omit<ClearDataConfirmDialogProps, 'open'>) {
  const [masterPassword, setMasterPassword] = useState('');
  const [showMaster, setShowMaster] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const masterInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const now = Date.now();
    setNowMs(now);
    if (!hasPin || masterCooldownUntil <= now) return;
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNowMs(current);
      if (current >= masterCooldownUntil) {
        setError('');
        window.clearInterval(timer);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [hasPin, masterCooldownUntil]);

  const cooldownRemainingSec =
    hasPin && masterCooldownUntil > nowMs
      ? Math.ceil((masterCooldownUntil - nowMs) / 1000)
      : 0;
  const inCooldown = hasPin && cooldownRemainingSec > 0;
  const deleteMatched = confirmText.trim().toLowerCase() === 'delete';
  const passwordReady = !hasPin || masterPassword.length > 0;
  const canSubmit = deleteMatched && passwordReady && !inCooldown && !submitting;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await onConfirm(hasPin ? masterPassword : undefined);
      if (res.ok) {
        onCancel();
      } else {
        setNowMs(Date.now());
        setError(res.error);
        if (hasPin) {
          setMasterPassword('');
          queueMicrotask(() => masterInputRef.current?.focus());
        }
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DialogShell
      title="Clear All App Data?"
      onCancel={() => {
        if (!submitting) onCancel();
      }}
    >
      {!isLocked && (
        <div
          className="card"
          style={{
            background: 'var(--color-background)',
            marginBottom: '14px',
            padding: '12px 14px',
          }}
        >
          <div className="num" style={{ fontSize: '15px', fontWeight: 600 }}>
            {accountCount} Accounts · {transactionCount} Entries
          </div>
        </div>
      )}

      <div className="banner banner-error" style={{ marginBottom: '14px' }}>
        <div className="banner-copy">
          <Warning size={18} aria-hidden="true" />
          <span>
            This permanently erases all accounts, transactions, categories, settings, and PIN lock.
            This cannot be undone.
          </span>
        </div>
      </div>

      <form className="form-stack" onSubmit={(e) => void handleSubmit(e)} noValidate>
        {hasPin && (
          <div>
            <label className="field-label" htmlFor="clear-master-input">
              Master Password
            </label>
            <div className="input-with-toggle">
              <input
                ref={masterInputRef}
                id="clear-master-input"
                className="text-input"
                type={showMaster ? 'text' : 'password'}
                autoComplete="off"
                placeholder="Enter Master Password"
                value={masterPassword}
                disabled={inCooldown || submitting}
                onChange={(e) => {
                  setMasterPassword(e.target.value);
                  if (error) setError('');
                }}
              />
              <button
                type="button"
                className="input-eye-btn"
                aria-pressed={showMaster}
                aria-label={showMaster ? 'Hide Master Password' : 'Show Master Password'}
                disabled={inCooldown || submitting}
                onClick={() => setShowMaster((prev) => !prev)}
              >
                {showMaster ? (
                  <EyeSlash size={20} aria-hidden="true" />
                ) : (
                  <Eye size={20} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
        )}

        <div>
          <label className="field-label" htmlFor="clear-confirm-text">
            Type "Delete" to confirm
          </label>
          <input
            id="clear-confirm-text"
            className="text-input"
            type="text"
            autoComplete="off"
            placeholder="Delete"
            value={confirmText}
            disabled={submitting}
            onChange={(e) => {
              setConfirmText(e.target.value);
              if (error) setError('');
            }}
          />
        </div>

        {inCooldown ? (
          <p className="field-error" role="alert" style={{ marginTop: '-6px' }}>
            Too many wrong attempts. Wait {cooldownRemainingSec} seconds and try again.
          </p>
        ) : (
          error && (
            <p className="field-error" role="alert" style={{ marginTop: '-6px' }}>
              {error}
            </p>
          )
        )}

        <div className="row-between">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onCancel}
            disabled={submitting}
          >
            Cancel
          </button>
          <button type="submit" className="btn btn-danger-fill" disabled={!canSubmit}>
            Clear All Data
          </button>
        </div>
      </form>
    </DialogShell>
  );
}

/**
 * Confirmation modal requiring Master Password (when PIN Lock is enabled) and typing "Delete"
 * before resetting all app data.
 */
export function ClearDataConfirmDialog({ open, ...props }: ClearDataConfirmDialogProps) {
  if (!open) return null;
  return <ClearDataForm {...props} />;
}
