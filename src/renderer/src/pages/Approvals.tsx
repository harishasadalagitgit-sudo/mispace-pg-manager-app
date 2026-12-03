import { useMemo, useState } from 'react'
import { addDoc, collection, doc, updateDoc } from 'firebase/firestore'
import { db } from '../lib/firebase'
import { useCollection } from '../hooks/useCollection'
import {
  AutoApprovalMatch,
  DeskExpenseEntry,
  DeskIncomeEntry,
  WebsiteIncomingPayment,
  WebsiteResident
} from '../lib/types'
import { expenseToWebsiteRecord, incomeToWebsiteRecord } from '../lib/mapping'
import {
  calculateOutstandingBalance,
  OCTOBER_TRANSITION_DATE,
  occupantsByRoomBed,
  paymentBelongsToResident
} from '../lib/rentCalc'
import { formatBedNum } from '../lib/bed'
import { getCurrentUserName } from '../lib/session'
import { showToast } from '../lib/toast'
import { promptText } from '../lib/promptDialog'
import RequireAdmin from '../components/RequireAdmin'
import {
  BankStatementMatch,
  matchEntryAgainstStatement,
  splitStatementLines
} from '../lib/bankStatement'

type PendingItem =
  | { kind: 'income'; entry: DeskIncomeEntry & { id: string } }
  | { kind: 'expense'; entry: DeskExpenseEntry & { id: string } }

export default function Approvals(): React.JSX.Element {
  const { data: incomeEntries } = useCollection<DeskIncomeEntry>('deskIncomeEntries', 'enteredAt')
  const { data: expenseEntries } = useCollection<DeskExpenseEntry>(
    'deskExpenseEntries',
    'enteredAt'
  )
  const { data: residents } = useCollection<WebsiteResident>('residents')
  const { data: incomingPayments } = useCollection<WebsiteIncomingPayment>('incomingPayments')
  const { data: autoApprovalMatches } = useCollection<AutoApprovalMatch>(
    'autoApprovalMatches',
    'checkedAt'
  )

  const [busyId, setBusyId] = useState<string | null>(null)
  const [checkingStatement, setCheckingStatement] = useState(false)
  const [statementMatches, setStatementMatches] = useState<Record<string, BankStatementMatch>>({})
  const [showAutoApprovals, setShowAutoApprovals] = useState(false)

  const pending: PendingItem[] = useMemo(() => {
    const incomeItems: PendingItem[] = incomeEntries
      .filter((e) => e.status === 'pending')
      .map((entry) => ({ kind: 'income', entry }))
    const expenseItems: PendingItem[] = expenseEntries
      .filter((e) => e.status === 'pending')
      .map((entry) => ({ kind: 'expense', entry }))
    return [...incomeItems, ...expenseItems].sort((a, b) =>
      a.entry.enteredAt < b.entry.enteredAt ? 1 : -1
    )
  }, [incomeEntries, expenseEntries])

  async function approve(item: PendingItem): Promise<void> {
    setBusyId(item.entry.id)
    try {
      const reviewedBy = getCurrentUserName() || 'Reviewer'
      const reviewedAt = new Date().toISOString()

      if (item.kind === 'income') {
        const record = incomeToWebsiteRecord(item.entry)
        const ref = await addDoc(collection(db, 'incomingPayments'), record)
        await updateDoc(doc(db, 'deskIncomeEntries', item.entry.id), {
          status: 'approved',
          reviewedBy,
          reviewedAt,
          linkedIncomingPaymentId: ref.id
        })

        const resident = residents.find(
          (r) => r.roomNum === item.entry.roomNum && r.bedNum === item.entry.bedNum
        )
        if (resident) {
          if (item.entry.isAdvance) {
            await updateDoc(doc(db, 'residents', resident.id), {
              securityDeposit: (resident.securityDeposit || 0) + item.entry.amount
            })
          } else {
            const occupants = occupantsByRoomBed(residents)
            const priorRentPayments = incomingPayments.filter(
              (p) =>
                p.paymentType === 'Hostel Resident Monthly' &&
                paymentBelongsToResident(p, resident, occupants)
            )
            const priorPaidLifetime = priorRentPayments.reduce((sum, p) => sum + (p.amount || 0), 0)
            const priorPaidSinceOctober = priorRentPayments
              .filter((p) => (p.paymentDate || '') >= OCTOBER_TRANSITION_DATE)
              .reduce((sum, p) => sum + (p.amount || 0), 0)
            const thisPaymentCounts = item.entry.date >= OCTOBER_TRANSITION_DATE
            const updatedBalance = calculateOutstandingBalance(
              resident.rentAmount || 0,
              resident.joiningDate || '',
              resident.preOctoberOutstandingBalance || 0,
              priorPaidLifetime + item.entry.amount,
              priorPaidSinceOctober + (thisPaymentCounts ? item.entry.amount : 0)
            )
            await updateDoc(doc(db, 'residents', resident.id), { balanceAmount: updatedBalance })
          }
        }
      } else {
        const record = expenseToWebsiteRecord(item.entry)
        const ref = await addDoc(collection(db, 'expenses'), record)
        await updateDoc(doc(db, 'deskExpenseEntries', item.entry.id), {
          status: 'approved',
          reviewedBy,
          reviewedAt,
          linkedExpenseId: ref.id
        })
      }
      showToast('Approved and written to the website database')
    } catch (err) {
      console.error(err)
      showToast('Approval failed: ' + (err as Error).message, 'error')
    } finally {
      setBusyId(null)
    }
  }

  async function reject(item: PendingItem): Promise<void> {
    const reason = (await promptText('Reason for rejecting (optional):')) || ''
    setBusyId(item.entry.id)
    try {
      const collectionName = item.kind === 'income' ? 'deskIncomeEntries' : 'deskExpenseEntries'
      await updateDoc(doc(db, collectionName, item.entry.id), {
        status: 'rejected',
        reviewedBy: getCurrentUserName() || 'Reviewer',
        reviewedAt: new Date().toISOString(),
        reviewNotes: reason
      })
      showToast('Entry rejected')
    } catch (err) {
      console.error(err)
      showToast('Failed to reject: ' + (err as Error).message, 'error')
    } finally {
      setBusyId(null)
    }
  }

  // Verification aid only — never approves anything itself. Reads an
  // admin-chosen PDF bank statement, and checks each pending INCOME entry
  // (rent/advance payments received) for a matching transaction line
  // (amount + payer name or reference), so the admin can approve with
  // confidence that the money actually landed. Expense entries are outgoing
  // payments, not deposits, so they're not checked against the statement.
  async function autoApprove(): Promise<void> {
    setCheckingStatement(true)
    try {
      const file = await window.api.importPdfStatement()
      if (!file.ok || !file.text) {
        if (file.ok) showToast('No text could be read from that PDF', 'error')
        return
      }
      const lines = splitStatementLines(file.text)
      const incomeItems = pending.filter(
        (item): item is PendingItem & { kind: 'income' } => item.kind === 'income'
      )
      const results: Record<string, BankStatementMatch> = {}
      for (const item of incomeItems) {
        results[item.entry.id] = matchEntryAgainstStatement(item.entry, lines)
      }
      setStatementMatches((prev) => ({ ...prev, ...results }))
      const matchedCount = Object.values(results).filter((r) => r.matched).length

      // Audit trail only — logs that a match was found, doesn't approve
      // anything. Lets anyone later see which pending entries were
      // confirmed against which statement and when.
      const checkedBy = getCurrentUserName() || 'Reviewer'
      const checkedAt = new Date().toISOString()
      await Promise.all(
        incomeItems
          .filter((item) => results[item.entry.id].matched)
          .map((item) =>
            addDoc(collection(db, 'autoApprovalMatches'), {
              deskIncomeEntryId: item.entry.id,
              amount: item.entry.amount,
              roomNum: item.entry.roomNum,
              bedNum: item.entry.bedNum,
              paidBy: item.entry.paidBy,
              date: item.entry.date,
              evidenceLine: results[item.entry.id].evidenceLine || '',
              statementFilePath: file.path || '',
              checkedBy,
              checkedAt
            })
          )
      )

      showToast(
        `Checked ${incomeItems.length} pending income entr${incomeItems.length === 1 ? 'y' : 'ies'} — ${matchedCount} found in the statement`
      )
    } catch (err) {
      console.error(err)
      showToast('Failed to read bank statement: ' + (err as Error).message, 'error')
    } finally {
      setCheckingStatement(false)
    }
  }

  return (
    <RequireAdmin>
      <div
        className="page-header"
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: 12
        }}
      >
        <div>
          <h1>Approvals</h1>
          <p>
            {pending.length} entr{pending.length === 1 ? 'y' : 'ies'} waiting for review.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
          <button className="btn btn-secondary" onClick={() => setShowAutoApprovals((v) => !v)}>
            {showAutoApprovals ? 'Hide auto-approvals' : 'Show auto-approvals'}
          </button>
          <button
            className="btn btn-secondary"
            onClick={autoApprove}
            disabled={checkingStatement}
            title="Upload a PDF bank statement to check which pending income entries show up as real transactions"
          >
            {checkingStatement ? 'Checking bank statement…' : 'Auto Approve — check bank statement'}
          </button>
        </div>
      </div>

      {showAutoApprovals && (
        <div className="card table-scroll">
          <div className="page-header" style={{ marginBottom: 12 }}>
            <h1 style={{ fontSize: 16 }}>Auto-approval matches</h1>
            <p>
              Pending income entries whose amount and payer name/reference were found in an uploaded
              bank statement — a verification aid only. These still need to be reviewed and approved
              manually above; nothing here was written to the live database automatically.
            </p>
          </div>
          {autoApprovalMatches.length === 0 ? (
            <div className="empty-state">
              No matches recorded yet — run &ldquo;Auto Approve — check bank statement&rdquo; above.
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Room</th>
                  <th>Bed</th>
                  <th>Paid by</th>
                  <th>Amount</th>
                  <th>Matched statement line</th>
                  <th>Checked by</th>
                  <th>Checked at</th>
                </tr>
              </thead>
              <tbody>
                {autoApprovalMatches.map((m) => (
                  <tr key={m.id}>
                    <td>{m.date}</td>
                    <td>{m.roomNum}</td>
                    <td>{m.bedNum}</td>
                    <td>{m.paidBy}</td>
                    <td>₹{m.amount.toLocaleString()}</td>
                    <td style={{ fontFamily: 'monospace', fontSize: 12 }}>{m.evidenceLine}</td>
                    <td>{m.checkedBy}</td>
                    <td>{new Date(m.checkedAt).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {pending.length === 0 ? (
        <div className="card empty-state">Nothing pending. All caught up.</div>
      ) : (
        pending.map((item) => (
          <div className="card" key={item.entry.id}>
            <div
              style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}
            >
              <div>
                <span className="pill pill-pending">
                  {item.kind === 'income' ? 'INCOME' : 'EXPENSE'}
                </span>
                <div style={{ marginTop: 8, fontSize: 15, fontWeight: 600 }}>
                  {item.kind === 'income'
                    ? `₹${item.entry.amount} — Room ${item.entry.roomNum} / ${formatBedNum(item.entry.bedNum)} — ${
                        item.entry.isAdvance ? 'Advance / Security Deposit' : item.entry.rentMonth
                      }`
                    : `₹${item.entry.amount} — ${item.entry.category}`}
                </div>
                <div style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 4 }}>
                  Date: {item.entry.date} · Mode: {item.entry.paymentMode} · Paid to:{' '}
                  {item.entry.paidTo} · Paid by: {item.entry.paidBy}
                  <br />
                  Entered by {item.entry.enteredBy} on{' '}
                  {new Date(item.entry.enteredAt).toLocaleString()}
                  {item.entry.remarks && <> · Remarks: {item.entry.remarks}</>}
                </div>
                {item.kind === 'income' && statementMatches[item.entry.id] && (
                  <div style={{ marginTop: 6, fontSize: 13 }}>
                    {statementMatches[item.entry.id].matched ? (
                      <div style={{ color: 'var(--success)', fontWeight: 600 }}>
                        ✅ Found in bank statement
                        {statementMatches[item.entry.id].evidenceLine && (
                          <div
                            style={{
                              fontWeight: 400,
                              color: 'var(--text-muted)',
                              fontFamily: 'monospace',
                              marginTop: 2
                            }}
                          >
                            {statementMatches[item.entry.id].evidenceLine}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div style={{ color: 'var(--warning)', fontWeight: 600 }}>
                        ⚠ Not found in uploaded bank statement
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  className="btn btn-success btn-sm"
                  disabled={busyId === item.entry.id}
                  onClick={() => approve(item)}
                >
                  Approve
                </button>
                <button
                  className="btn btn-danger btn-sm"
                  disabled={busyId === item.entry.id}
                  onClick={() => reject(item)}
                >
                  Reject
                </button>
              </div>
            </div>
          </div>
        ))
      )}
    </RequireAdmin>
  )
}
