import { useState, type FormEvent } from 'react';
import { getTodayLocalISO } from '../domain/dates';
import type { FdCommand, FdTerms } from '../domain/fdTypes';
import { parseRupeesToPaise } from '../domain/money';
import { validateTransactionAmount } from '../domain/validation';
import { createId, useApp } from '../state/AppContext';

interface Props {
  accountId?: string;
  onClose: () => void;
  transfer?: boolean;
  setup?: boolean;
}

export function AccountTypeSelector({ fixed, onChange }: {
  fixed: boolean;
  onChange: (fixed: boolean) => void;
}) {
  return (
    <div className="segmented-2" role="group" aria-label="Account type">
      <button type="button" className="chip-btn" aria-pressed={!fixed} onClick={() => onChange(false)}>
        Savings Account
      </button>
      <button type="button" className="chip-btn" aria-pressed={fixed} onClick={() => onChange(true)}>
        Fixed Deposit
      </button>
    </div>
  );
}

export function FdFundingForm({ accountId, onClose, transfer = false, setup = false }: Props) {
  const { accounts, isLocked, openPinModal } = useApp();
  const [selected, setSelected] = useState(accountId ?? '');
  if (isLocked) {
    return (
      <div className="form-stack">
        <p>Unlock to manage fixed deposits</p>
        <button type="button" className="btn btn-primary" onClick={() => openPinModal('unlock')}>
          Unlock
        </button>
      </div>
    );
  }

  const schemes = accounts.filter(a => a.fd && !a.archived && !a.deleted);
  const scheme = schemes.find(a => a.id === selected);
  if (selected && !scheme) {
    return <p role="alert">This fixed deposit is unavailable. Cancel and select an active scheme.</p>;
  }
  return (
    <div className="form-stack">
      {!setup && (
        <label className="field-label">
          FD scheme
          <select className="select-input" value={selected} onChange={e => setSelected(e.target.value)}>
            <option value="">New fixed deposit</option>
            {schemes.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
      )}
      <FundingFields key={selected} schemeId={selected} transfer={transfer} onClose={onClose} />
    </div>
  );
}

function FundingFields({ schemeId, transfer, onClose }: {
  schemeId: string;
  transfer: boolean;
  onClose: () => void;
}) {
  const { accounts, previewFd, commitFd } = useApp();
  const savings = accounts.filter(a => !a.fd && !a.archived && !a.deleted);
  const scheme = accounts.find(a => a.id === schemeId);
  const terms = scheme?.fd;
  const [schedule, setSchedule] = useState<FdTerms['schedule']>(terms?.schedule ?? 'annual');
  const [existing, setExisting] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const today = getTodayLocalISO();
  const recipient = terms?.recipientId;
  const replaceRecipient = !!recipient && !savings.some(a => a.id === recipient);
  const chooseRecipient = !terms || replaceRecipient;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const data = new FormData(event.currentTarget);
    const read = (name: string) => String(data.get(name) ?? '').trim();
    const amount = validateTransactionAmount(read('amount'));
    if (!amount.valid) return setError(amount.error);
    const retainedPaise = parseRupeesToPaise(read('retained') || '0');
    if (retainedPaise === null) return setError('Enter a valid non-negative retained amount.');
    const name = read('name');
    const destination = read('destination');
    const rate = read('rate').replace(/^\./, '0.').replace(/(\.\d{2})0+$/, '$1');
    const rateBps = parseRupeesToPaise(rate);
    const termMonths = Number(read('term'));
    const customMonths = Number(read('interval'));
    if (!terms && !name) return setError('Enter an account name.');
    if (!terms && (!rateBps || !Number.isInteger(termMonths) || termMonths < 1 || termMonths >= 120000)) {
      return setError('Enter a positive rate and a valid term in whole months.');
    }
    if (!terms && schedule === 'custom' && (!Number.isSafeInteger(customMonths) || customMonths < 1)) {
      return setError('Enter a positive whole number of months between payouts.');
    }
    if (chooseRecipient && !destination) return setError('Select an interest destination.');
    const sourceId = read('source');
    if (transfer && !sourceId) return setError('Select a Savings account.');
    const recipientId = destination === 'retained' ? null : destination;
    const fd = terms ? { ...terms, ...(replaceRecipient && { recipientId }) } : {
      rateBps: rateBps!,
      termMonths,
      schedule,
      ...(schedule === 'custom' && { customMonths }),
      recipientId,
    };
    const accountId = schemeId || createId('acc');
    const command: FdCommand = {
      type: 'fund',
      input: {
        deposit: {
          id: createId('fd'), fundingId: createId('tx'), accountId,
          start: read('date'), principalPaise: amount.paise, terms: fd,
        },
        ...(!scheme && {
          newAccount: { id: accountId, name, fd, startingBalancePaise: 0, archived: false,
            createdAt: new Date().toISOString() },
        }),
        ...(sourceId && { sourceId }),
        ...(replaceRecipient && { replacementRecipientId: recipientId }),
        existingFd: existing,
        includedInterest: data.has('included'),
        retainedPaise,
      },
    };
    setSaving(true);
    setError('');
    try {
      const { revision } = previewFd(command);
      await commitFd(command, revision);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the fixed deposit.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="form-stack fd-funding" onSubmit={submit} onChange={() => setError('')}>
      {!scheme && (
        <label className="field-label">
          Account name
          <input className="text-input" name="name" required />
        </label>
      )}
      <div className="filter-grid">
        <label className="field-label">
          Annual rate (%)
          <input className="text-input" name="rate" type="number" min="0.01" step="0.01"
            required disabled={!!terms} defaultValue={terms && terms.rateBps / 100} />
        </label>
        <label className="field-label">
          Term (months)
          <input className="text-input" name="term" type="number" min="1" max="119999"
            required disabled={!!terms} defaultValue={terms?.termMonths} />
        </label>
      </div>
      <label className="field-label">
        Payout schedule
        <select className="select-input" value={schedule} disabled={!!terms}
          onChange={e => setSchedule(e.target.value as FdTerms['schedule'])}>
          <option value="monthly">Monthly</option>
          <option value="quarterly">Quarterly</option>
          <option value="half-yearly">Half-yearly</option>
          <option value="annual">Annual</option>
          <option value="maturity">At maturity</option>
          <option value="custom">Custom</option>
        </select>
      </label>
      {schedule === 'custom' && (
        <label className="field-label">
          Months between payouts
          <input className="text-input" type="number" name="interval" min="1" required
            disabled={!!terms} defaultValue={terms?.customMonths} />
        </label>
      )}
      <label className="field-label">
        Interest destination
        <select className="select-input" name="destination" required disabled={!chooseRecipient}
          defaultValue={chooseRecipient ? '' : recipient ?? 'retained'}>
          <option value="" disabled>Select destination</option>
          <option value="retained">Keep in FD</option>
          {savings.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </label>
      {replaceRecipient && (
        <p className="field-hint">The previous destination is unavailable. Choose where future deposits pay interest.</p>
      )}
      <label className="field-label">
        Funding source
        <select className="select-input" name="source" required={transfer} defaultValue="">
          <option value="" disabled={transfer}>{transfer ? 'Select Savings account' : 'Outside funds'}</option>
          {savings.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </label>
      <label className="field-label">
        Amount (₹)
        <input className="text-input" inputMode="decimal" name="amount" required />
      </label>
      <label className="fd-check">
        <input type="checkbox" checked={existing} onChange={e => setExisting(e.target.checked)} />
        Existing deposit
      </label>
      <label className="field-label">
        {existing ? 'Original deposit date' : 'Date added'}
        <input className="text-input" type="date" name="date" defaultValue={today} max={today} required />
      </label>
      {existing && (
        <>
          <label className="field-label">
            Retained interest (₹)
            <input className="text-input" name="retained" inputMode="decimal" placeholder="0" />
          </label>
          <label className="fd-check">
            <input type="checkbox" name="included" />
            Interest already included in my balance
          </label>
        </>
      )}
      {error && <p role="alert" className="field-error">{error}</p>}
      <div className="row-gap-8">
        <button className="btn btn-primary" disabled={saving}>
          {scheme ? 'Add money' : 'Create FD'}
        </button>
        <button type="button" className="btn btn-secondary" disabled={saving} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
