import { useEffect, useState } from 'react';
import { BottomNav } from './components/BottomNav';
import { EditTransactionDialog } from './components/EditTransactionDialog';
import { FdReviewDialog } from './components/FdReviewDialog';
import { PinModal } from './components/PinModal';
import { AppProvider, useApp } from './state/AppContext';
import { AllTransactionsView } from './views/AllTransactionsView';
import { BankHistoryView } from './views/BankHistoryView';
import { FixedDepositView } from './views/FixedDepositView';
import { HomeView } from './views/HomeView';
import { ManageView } from './views/ManageView';
import { RecordView } from './views/RecordView';

/**
 * Main mobile phone-frame shell coordinating active view rendering, bottom navigation, and edit dialog.
 */
export function AppShell() {
  const {
    loading, securityUnresolved, storageError, view, isLocked, dataEpoch, transactions, navigate, fdReview, setFdReview,
  } = useApp();
  const [editingTxId, setEditingTxId] = useState<string | null>(null);

  useEffect(() => {
    setEditingTxId(null);
    setFdReview(null);
  }, [dataEpoch, setFdReview]);

  useEffect(() => {
    if (editingTxId && !transactions.some((item) => item.id === editingTxId)) {
      setEditingTxId(null);
    }
  }, [editingTxId, transactions]);

  useEffect(() => {
    if (isLocked) {
      setEditingTxId(null);
      setFdReview(null);
    }
  }, [isLocked, setFdReview]);

  if (loading || securityUnresolved) {
    return (
      <div className="phone-frame">
        <header className="android-topbar">
          <div className="topbar-left">
            <h1 className="topbar-title">Expenses</h1>
          </div>
        </header>
        <div className="phone-scroll">
          <section className="card" aria-label={securityUnresolved ? 'Storage error' : 'Loading'}>
            <p className="sub-caption" style={{ margin: 0 }}>
              {securityUnresolved ? storageError : 'Loading your accounts…'}
            </p>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="phone-frame">
      {view === 'fd' && <FixedDepositView />}
      {view === 'home' && <HomeView onEditTx={setEditingTxId} />}
      {view === 'record' && <RecordView />}
      {view === 'bank-tx' && <BankHistoryView onEditTx={setEditingTxId} />}
      {view === 'all' && <AllTransactionsView onEditTx={setEditingTxId} />}
      {view === 'manage' && <ManageView />}
      <BottomNav
        currentView={view}
        onSelectHome={() => {
          setEditingTxId(null);
          navigate('home');
        }}
        onSelectRecord={() => {
          setEditingTxId(null);
          navigate('record');
        }}
      />
      <EditTransactionDialog
        txId={isLocked ? null : editingTxId}
        onClose={() => setEditingTxId(null)}
      />
      {fdReview && !isLocked &&
        <FdReviewDialog key={fdReview.type} command={fdReview} onClose={() => setFdReview(null)} />}
      <PinModal />
    </div>
  );
}

/**
 * Root application component providing persisted IndexedDB state to the UI shell.
 */
export default function App() {
  return (
    <AppProvider>
      <AppShell />
    </AppProvider>
  );
}
