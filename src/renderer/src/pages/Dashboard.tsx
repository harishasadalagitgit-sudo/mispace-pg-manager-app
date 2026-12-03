import { Fragment, useMemo, useState } from 'react'
import { doc, setDoc } from 'firebase/firestore'
import { db } from '../lib/firebase'
import { useCollection } from '../hooks/useCollection'
import {
  AppSettings,
  Booking,
  DashboardAlertState,
  DeskExpenseEntry,
  DeskIncomeEntry,
  WebsiteEnquiry,
  WebsiteExpense,
  WebsiteIncomingPayment,
  WebsiteResident,
  WebsiteRoom
} from '../lib/types'
import { getCurrentUserName } from '../lib/session'
import { showToast } from '../lib/toast'
import { useAuth } from '../lib/auth'
import { buildGmailComposeUrl } from '../lib/gmail'
import { Link } from 'react-router-dom'
import bedIcon from '../assets/bedimageforicon.png'
import {
  calculateOutstandingBalance,
  monthlyPaymentStatus,
  nextDueDate,
  daysOverdue,
  occupantsByRoomBed,
  OCTOBER_TRANSITION_DATE,
  paymentBelongsToResident
} from '../lib/rentCalc'

function currentMonthPrefix(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function toLocalISODate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`
}

function isMonthEndReminderDay(): boolean {
  const day = new Date().getDate()
  return day === 29 || day === 30
}

// Desktop expense entries preserve their fine-grained category (e.g. "Rent")
// in the notes field — needed to tell an actual "Rent" expense (the PG's own
// rent paid to the building owner) apart from the generic "Others" bucket
// both map to on the website side.
function expenseCategory(e: WebsiteExpense): string {
  const match = e.notes?.match(/^Category:\s*([^—]+)/)
  return match ? match[1].trim() : e.expenseType
}

const DEFAULT_EXPENSE_ALERT_THRESHOLD = 550000

export default function Dashboard(): React.JSX.Element {
  const { role } = useAuth()
  const { data: rooms } = useCollection<WebsiteRoom>('rooms')
  const { data: residents } = useCollection<WebsiteResident>('residents')
  const { data: incomingPayments } = useCollection<WebsiteIncomingPayment>('incomingPayments')
  const { data: expenses } = useCollection<WebsiteExpense>('expenses')
  const { data: deskIncome } = useCollection<DeskIncomeEntry>('deskIncomeEntries')
  const { data: deskExpense } = useCollection<DeskExpenseEntry>('deskExpenseEntries')
  const { data: bookings } = useCollection<Booking>('bookings')
  const { data: enquiries } = useCollection<WebsiteEnquiry>('enquiries')
  const { data: appSettings } = useCollection<AppSettings>('appSettings')
  const { data: dashboardAlerts } = useCollection<DashboardAlertState>('dashboardAlerts')

  const [showVacancies, setShowVacancies] = useState(false)
  const [showTodaysCollections, setShowTodaysCollections] = useState(false)
  const [reminderEmail, setReminderEmail] = useState('')
  const [showMonthReport, setShowMonthReport] = useState(false)
  const [reportType, setReportType] = useState<'income' | 'expenses'>('income')
  const [reportMonth, setReportMonth] = useState(() => currentMonthPrefix())

  // Every month from now back 23 months — the range the "report for a
  // month" dropdown lets staff pick from.
  const reportMonthOptions = useMemo(() => {
    const now = new Date()
    return Array.from({ length: 24 }, (_, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
      return {
        key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
        label: d.toLocaleString('default', { month: 'long', year: 'numeric' })
      }
    })
  }, [])

  // Every approved incomingPayments record dated within the selected month,
  // newest first.
  const incomeForMonth = useMemo(
    () =>
      incomingPayments
        .filter((p) => (p.paymentDate || '').startsWith(reportMonth))
        .sort((a, b) => (b.paymentDate || '').localeCompare(a.paymentDate || '')),
    [incomingPayments, reportMonth]
  )
  const incomeForMonthTotal = incomeForMonth.reduce((sum, p) => sum + (p.amount || 0), 0)

  // Sharing type (capacity + A/C) per room number, for labeling each
  // room's group header in the income-by-room report below.
  const roomInfoByNum = useMemo(() => {
    const map = new Map<string, { capacity: number; isAc: boolean }>()
    for (const r of rooms) {
      map.set(r.roomNum, { capacity: r.capacity || 6, isAc: r.isAc || false })
    }
    return map
  }, [rooms])

  // Income grouped by room number, rooms in ascending order — each group's
  // own payments stay in the newest-first order from incomeForMonth above.
  const incomeByRoom = useMemo(() => {
    const groups = new Map<string, typeof incomeForMonth>()
    for (const p of incomeForMonth) {
      const key = p.roomNum || '—'
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(p)
    }
    return Array.from(groups.entries()).sort(([a], [b]) => {
      const an = Number(a)
      const bn = Number(b)
      if (!isNaN(an) && !isNaN(bn)) return an - bn
      return a.localeCompare(b)
    })
  }, [incomeForMonth])

  // Every approved expenses record dated within the selected month, newest first.
  const expensesForMonth = useMemo(
    () =>
      expenses
        .filter((e) => (e.dateOfPayment || '').startsWith(reportMonth))
        .sort((a, b) => (b.dateOfPayment || '').localeCompare(a.dateOfPayment || '')),
    [expenses, reportMonth]
  )
  const expensesForMonthTotal = expensesForMonth.reduce((sum, e) => sum + (e.amount || 0), 0)

  // Expenses grouped by category, categories in alphabetical order — each
  // group's own expenses stay in the newest-first order from
  // expensesForMonth above.
  const expensesByCategory = useMemo(() => {
    const groups = new Map<string, typeof expensesForMonth>()
    for (const e of expensesForMonth) {
      const key = expenseCategory(e)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key)!.push(e)
    }
    return Array.from(groups.entries()).sort(([a], [b]) => a.localeCompare(b))
  }, [expensesForMonth])

  // Residents whose next rent due date falls within the next 3 days
  // (today + 0..3) — e.g. today Aug 11 -> due dates Aug 11/12/13/14 qualify.
  type CollectionFlag = 'darkgreen' | 'green' | 'yellow' | 'orange' | 'red'

  // Any resident whose current outstanding balance exceeds this is surfaced
  // for follow-up — the sole inclusion criterion for "Today's Collections".
  const COLLECTIONS_BALANCE_THRESHOLD = 2500

  const todaysCollections = useMemo(() => {
    const today = new Date()

    const occupants = occupantsByRoomBed(residents)
    return residents
      .filter((r) => r.joiningDate)
      .map((r) => {
        // Computed live from the same formula "Recalculate balances" uses,
        // rather than trusting the resident's stored balanceAmount — that
        // field only updates when someone clicks Recalculate, so it can
        // go stale (e.g. after a rent-calc formula change) and throw off
        // every alarm/reminder here.
        const rentPayments = incomingPayments.filter(
          (p) =>
            p.paymentType === 'Hostel Resident Monthly' && paymentBelongsToResident(p, r, occupants)
        )
        const priorPaidLifetime = rentPayments.reduce((sum, p) => sum + (p.amount || 0), 0)
        const priorPaidSinceOctober = rentPayments
          .filter((p) => (p.paymentDate || '') >= OCTOBER_TRANSITION_DATE)
          .reduce((sum, p) => sum + (p.amount || 0), 0)
        const balance = calculateOutstandingBalance(
          r.rentAmount || 0,
          r.joiningDate || '',
          r.preOctoberOutstandingBalance || 0,
          priorPaidLifetime,
          priorPaidSinceOctober,
          today
        )
        if (balance <= COLLECTIONS_BALANCE_THRESHOLD) return null

        const overdueDays = daysOverdue(r.rentAmount || 0, balance, r.joiningDate || '', today)
        const rent = r.rentAmount || 0
        // A balance that's an exact multiple of rent means nothing was paid
        // toward the outstanding cycle(s) — a partial payment leaves a
        // remainder. Only meaningful once they're actually overdue.
        const fullyUnpaid = overdueDays > 0 && rent > 0 && balance % rent === 0

        // Someone can look fine by the coarse balance check (not yet a full
        // month behind, so overdueDays is 0) while having paid almost
        // nothing toward the CURRENT month specifically — catch that here
        // instead of waiting for them to cross into a full month overdue.
        const thisMonthKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`
        const thisMonthStatus = monthlyPaymentStatus(
          rent,
          r.joiningDate || '',
          priorPaidLifetime,
          today
        ).get(thisMonthKey)
        const paidBelowThreshold =
          !!thisMonthStatus &&
          thisMonthStatus.due > 0 &&
          thisMonthStatus.amount / thisMonthStatus.due < 0.15

        let flag: CollectionFlag
        let action: string
        if (overdueDays === 0) {
          if (paidBelowThreshold) {
            flag = 'orange'
            action = 'Warning — paid less than 15% of this month’s rent'
          } else {
            flag = 'darkgreen'
            action = 'Send reminder — due date approaching'
          }
        } else if (overdueDays <= 7) {
          // Small outstanding balance within the 1-week grace window isn't
          // worth an escalated color — treat it like a reminder, not a warning.
          flag = balance <= 2000 ? 'green' : 'yellow'
          action = fullyUnpaid ? 'Warning — full rent not paid' : 'Warning — partial rent paid'
        } else if (fullyUnpaid) {
          flag = 'red'
          action = 'Warning — full rent not paid'
        } else {
          flag = 'orange'
          action = 'Warning — partial rent paid'
        }

        // Always exactly the outstanding balance — never more, never a
        // separate "one month at a time" figure.
        const minDue = balance

        return {
          resident: r,
          balance,
          due: nextDueDate(r.joiningDate || '', today),
          overdueDays,
          redFlag: overdueDays > 0,
          paidBelowThreshold,
          flag,
          action,
          minDue
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort(
        (a, b) =>
          Number(a.resident.roomNum) - Number(b.resident.roomNum) ||
          (a.resident.bedNum || 0) - (b.resident.bedNum || 0)
      )
  }, [residents, incomingPayments])

  function sendRemindersEmail(): void {
    const to = reminderEmail.trim()
    if (!to) {
      showToast('Enter an email address to send to', 'error')
      return
    }
    if (todaysCollections.length === 0) {
      showToast('Nothing to send — no outstanding alarms or reminders', 'error')
      return
    }
    const subject = `Hostel Fee Overdue Alarms and Friendly Reminders — ${toLocalISODate(new Date())}`
    const lines = todaysCollections.map(
      ({ resident: r, balance, due, action, overdueDays, minDue }) => {
        const overdueNote = overdueDays > 0 ? ` (${overdueDays}d overdue)` : ''
        return `${r.name} — Room ${r.roomNum}, Bed ${r.bedNum ?? '—'} | Due: ${due} | Balance: ₹${Math.round(
          balance
        ).toLocaleString()} | Min. to pay: ${minDue ? `₹${Math.round(minDue).toLocaleString()}` : '—'} | ${action}${overdueNote} | Mobile: ${r.mobileNumber || '—'}`
      }
    )
    const body = [
      'Hostel Fee Overdue Alarms and Friendly Reminders',
      `Outstanding balance greater than ₹${COLLECTIONS_BALANCE_THRESHOLD.toLocaleString()}.`,
      '',
      ...lines
    ].join('\n')
    window.open(buildGmailComposeUrl({ to, subject, body }), '_blank')
  }

  const month = currentMonthPrefix()
  const expenseAlertThreshold =
    appSettings.find((s) => s.id === 'dashboard')?.expenseAlertThreshold ??
    DEFAULT_EXPENSE_ALERT_THRESHOLD
  const alertState = dashboardAlerts.find((a) => a.id === month)
  const expenseAlertDismissed = alertState?.expenseAlertDismissed === true

  async function dismissExpenseAlert(): Promise<void> {
    try {
      await setDoc(
        doc(db, 'dashboardAlerts', month),
        {
          month,
          expenseAlertDismissed: true,
          dismissedBy: getCurrentUserName() || 'Admin',
          dismissedAt: new Date().toISOString()
        },
        { merge: true }
      )
    } catch (err) {
      console.error(err)
      showToast('Failed to dismiss alert: ' + (err as Error).message, 'error')
    }
  }

  const monthIncome = useMemo(
    () =>
      incomingPayments
        .filter((p) => p.paymentDate?.startsWith(month))
        .reduce((sum, p) => sum + (p.amount || 0), 0),
    [incomingPayments, month]
  )

  const monthExpense = useMemo(
    () =>
      expenses
        .filter((e) => e.dateOfPayment?.startsWith(month))
        .reduce((sum, e) => sum + (e.amount || 0), 0),
    [expenses, month]
  )

  // Fixed building rent the PG itself pays — ₹4.5L/month, but 0 for
  // June and July 2026 (before the lease started).
  const BUILDING_RENT = 450000
  const buildingRentForMonth = month < '2026-08' ? 0 : BUILDING_RENT

  // Total expenses (Rent, gas, rice bags, groceries, utility bills, employee
  // salaries, meat, eggs, curd, vegetables, and everything else) excluding
  // the PG's own building Rent — alerts once it crosses the configurable
  // threshold set in Settings (see expenseAlertThreshold below).
  const monthExpenseExcludingRent = useMemo(
    () =>
      expenses
        .filter((e) => e.dateOfPayment?.startsWith(month) && expenseCategory(e) !== 'Rent')
        .reduce((sum, e) => sum + (e.amount || 0), 0),
    [expenses, month]
  )

  const pendingCount =
    deskIncome.filter((e) => e.status === 'pending').length +
    deskExpense.filter((e) => e.status === 'pending').length

  const totalCapacity = rooms.reduce((sum, r) => sum + (r.capacity || 6), 0)
  const totalOccupied = rooms.reduce((sum, r) => sum + (r.occupiedCount || 0), 0)
  const pendingBookingsList = bookings.filter((b) => b.status === 'pending')
  const pendingBookingsCount = pendingBookingsList.length
  const totalReservedByBookings = pendingBookingsList.filter((b) => b.roomNum && b.bedNum).length
  const totalVacantBeds = totalCapacity - totalOccupied - totalReservedByBookings
  const pendingEnquiriesCount = enquiries.filter((e) => e.status === 'Pending').length

  // Group rooms by sharing type (capacity), and work out exactly which beds
  // are vacant in each room from the residents actually assigned to it.
  const vacancyBySharing = useMemo(() => {
    const pendingBookings = bookings.filter((b) => b.status === 'pending')
    const roomsWithVacantBeds = rooms.map((room) => {
      const occupiedBeds = new Set(
        residents.filter((r) => r.roomNum === room.roomNum).map((r) => r.bedNum)
      )
      const reservedBeds = new Set(
        pendingBookings.filter((b) => b.roomNum === room.roomNum).map((b) => b.bedNum)
      )
      const vacatingResidentsInRoom = residents.filter(
        (r) => r.roomNum === room.roomNum && r.isVacating
      )
      const vacatingBeds = new Set(vacatingResidentsInRoom.map((r) => r.bedNum))
      const vacateDateByBed = new Map(
        vacatingResidentsInRoom.map((r) => [r.bedNum, r.expectedVacateDate || ''])
      )
      const vacantBedNums = Array.from({ length: room.capacity || 6 }, (_, i) => i + 1).filter(
        (b) => !occupiedBeds.has(b) && !reservedBeds.has(b)
      )
      const reservedBedNums = Array.from({ length: room.capacity || 6 }, (_, i) => i + 1).filter(
        (b) => reservedBeds.has(b)
      )
      const vacatingBedNums = Array.from({ length: room.capacity || 6 }, (_, i) => i + 1).filter(
        (b) => vacatingBeds.has(b)
      )
      const allBeds = Array.from({ length: room.capacity || 6 }, (_, i) => i + 1).map((b) => ({
        bedNum: b,
        status: vacatingBeds.has(b)
          ? ('vacating' as const)
          : occupiedBeds.has(b)
            ? ('occupied' as const)
            : reservedBeds.has(b)
              ? ('reserved' as const)
              : ('vacant' as const),
        vacateDate: vacateDateByBed.get(b) || ''
      }))
      return { room, vacantBedNums, reservedBedNums, vacatingBedNums, allBeds }
    })

    const groups = new Map<
      number,
      { totalVacantBeds: number; totalVacatingBeds: number; rooms: typeof roomsWithVacantBeds }
    >()
    for (const entry of roomsWithVacantBeds) {
      if (
        entry.vacantBedNums.length === 0 &&
        entry.reservedBedNums.length === 0 &&
        entry.vacatingBedNums.length === 0
      )
        continue
      const capacity = entry.room.capacity || 6
      const group = groups.get(capacity) || { totalVacantBeds: 0, totalVacatingBeds: 0, rooms: [] }
      group.totalVacantBeds += entry.vacantBedNums.length
      group.totalVacatingBeds += entry.vacatingBedNums.length
      group.rooms.push(entry)
      groups.set(capacity, group)
    }
    return Array.from(groups.entries())
      .map(([capacity, group]) => ({ capacity, ...group }))
      .sort((a, b) => a.capacity - b.capacity)
  }, [rooms, residents, bookings])

  return (
    <>
      {monthExpenseExcludingRent > expenseAlertThreshold && !expenseAlertDismissed && (
        <div
          className="card"
          style={{
            borderColor: 'var(--danger)',
            borderWidth: 2,
            background: 'var(--danger-bg, #fdecec)',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            marginBottom: 20
          }}
        >
          <div>
            ⚠ Expenses excluding Rent this month are{' '}
            <strong>₹{monthExpenseExcludingRent.toLocaleString()}</strong>, over the ₹
            {expenseAlertThreshold.toLocaleString()} alert threshold — keep an eye on spending.{' '}
            <Link to="/reports">Review expense report →</Link>
          </div>
          {role === 'admin' && (
            <button className="btn btn-secondary btn-sm" onClick={dismissExpenseAlert}>
              Dismiss
            </button>
          )}
        </div>
      )}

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
          <h1>Dashboard</h1>
          <p>Approved totals for the current month, live from the website database.</p>
        </div>
        <button className="btn btn-secondary" onClick={() => setShowMonthReport((v) => !v)}>
          {showMonthReport ? 'Hide report for month' : 'Show report for month'}
        </button>
      </div>

      {showMonthReport && (
        <div className="card table-scroll">
          <div
            className="page-header"
            style={{
              marginBottom: 12,
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: 12
            }}
          >
            <div>
              <h1 style={{ fontSize: 16 }}>Report for month</h1>
              <p>
                {reportType === 'income'
                  ? `${incomeForMonth.length} payment${incomeForMonth.length === 1 ? '' : 's'} totalling ₹${incomeForMonthTotal.toLocaleString()}`
                  : `${expensesForMonth.length} expense${expensesForMonth.length === 1 ? '' : 's'} totalling ₹${expensesForMonthTotal.toLocaleString()}`}
              </p>
            </div>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <div className="form-field" style={{ minWidth: 140 }}>
                <label>Type</label>
                <select
                  value={reportType}
                  onChange={(e) => setReportType(e.target.value as 'income' | 'expenses')}
                >
                  <option value="income">Income</option>
                  <option value="expenses">Expenses</option>
                </select>
              </div>
              <div className="form-field" style={{ minWidth: 180 }}>
                <label>Month</label>
                <select value={reportMonth} onChange={(e) => setReportMonth(e.target.value)}>
                  {reportMonthOptions.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
          {reportType === 'income' ? (
            incomeForMonth.length === 0 ? (
              <div className="empty-state">No income recorded for this month.</div>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Resident / Payee</th>
                    <th>Room</th>
                    <th>Bed</th>
                    <th>Type</th>
                    <th>Mode</th>
                    <th>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {incomeByRoom.map(([room, payments]) => {
                    const roomTotal = payments.reduce((sum, p) => sum + (p.amount || 0), 0)
                    const info = roomInfoByNum.get(room)
                    const sharingLabel = info
                      ? `${info.capacity === 1 ? 'Single share' : `${info.capacity}-share`} · ${info.isAc ? 'A/C' : 'Non-A/C'}`
                      : null
                    return (
                      <Fragment key={room}>
                        <tr style={{ background: 'var(--bg)' }}>
                          <td colSpan={6} style={{ fontWeight: 600 }}>
                            Room {room}
                            {sharingLabel && (
                              <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}>
                                {' '}
                                ({sharingLabel})
                              </span>
                            )}
                          </td>
                          <td style={{ fontWeight: 600 }}>₹{roomTotal.toLocaleString()}</td>
                        </tr>
                        {payments.map((p) => (
                          <tr key={p.id}>
                            <td>{p.paymentDate}</td>
                            <td>{p.residentName || '—'}</td>
                            <td>{p.roomNum || '—'}</td>
                            <td>{p.bedNum ?? '—'}</td>
                            <td>{p.paymentType}</td>
                            <td>{p.paidInCash ? 'Cash' : 'Online'}</td>
                            <td>₹{(p.amount || 0).toLocaleString()}</td>
                          </tr>
                        ))}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            )
          ) : expensesForMonth.length === 0 ? (
            <div className="empty-state">No expenses recorded for this month.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Recipient</th>
                  <th>Category</th>
                  <th>Mode</th>
                  <th>Amount</th>
                </tr>
              </thead>
              <tbody>
                {expensesByCategory.map(([category, items]) => {
                  const categoryTotal = items.reduce((sum, e) => sum + (e.amount || 0), 0)
                  return (
                    <Fragment key={category}>
                      <tr style={{ background: 'var(--bg)' }}>
                        <td colSpan={4} style={{ fontWeight: 600 }}>
                          {category}
                        </td>
                        <td style={{ fontWeight: 600 }}>₹{categoryTotal.toLocaleString()}</td>
                      </tr>
                      {items.map((e) => (
                        <tr key={e.id}>
                          <td>{e.dateOfPayment}</td>
                          <td>{e.recipient || '—'}</td>
                          <td>{expenseCategory(e)}</td>
                          <td>{e.paidInCash ? 'Cash' : 'Online'}</td>
                          <td>₹{(e.amount || 0).toLocaleString()}</td>
                        </tr>
                      ))}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      <div className="stat-grid">
        {role === 'admin' && (
          <div className="stat-card">
            <div className="label">Income this month</div>
            <div className="value income">₹{monthIncome.toLocaleString()}</div>
          </div>
        )}
        <div className="stat-card">
          <div className="label">Expense this month</div>
          <div className="value expense">₹{monthExpense.toLocaleString()}</div>
        </div>
        {role === 'admin' && (
          <div className="stat-card">
            <div className="label">Net this month</div>
            <div className="value">
              ₹{(monthIncome - monthExpenseExcludingRent - buildingRentForMonth).toLocaleString()}
            </div>
            {buildingRentForMonth > 0 && (
              <span className="hint">
                Includes ₹{buildingRentForMonth.toLocaleString()} building rent
              </span>
            )}
          </div>
        )}
        <div className="stat-card">
          <div className="label">Expenses excl. Rent this month</div>
          <div
            className="value"
            style={
              monthExpenseExcludingRent > expenseAlertThreshold
                ? { color: 'var(--danger)' }
                : undefined
            }
          >
            ₹{monthExpenseExcludingRent.toLocaleString()}
          </div>
          <span className="hint">Target: stay under ₹{expenseAlertThreshold.toLocaleString()}</span>
        </div>
        <div className="stat-card">
          <div className="label">Occupancy</div>
          <div className="value">
            {totalOccupied}/{totalCapacity}
          </div>
        </div>
        <div className="stat-card">
          <div className="label">Vacant beds</div>
          <div className="value">{totalVacantBeds}</div>
          <Link to="/directory?tab=vacant" style={{ fontSize: 12 }}>
            View vacant rooms →
          </Link>
        </div>
        <div className="stat-card">
          <div className="label">Bookings not moved in</div>
          <div className="value">{pendingBookingsCount}</div>
          <Link to="/bookings" style={{ fontSize: 12 }}>
            View bookings →
          </Link>
        </div>
        <div className="stat-card">
          <div className="label">Pending enquiries</div>
          <div className="value">{pendingEnquiriesCount}</div>
          <Link to="/directory?tab=enquiries" style={{ fontSize: 12 }}>
            View enquiries →
          </Link>
        </div>
        <div
          className="stat-card"
          onClick={() => setShowTodaysCollections((v) => !v)}
          style={{ cursor: 'pointer' }}
        >
          <div className="label">Today's Collections</div>
          <div className="value">{todaysCollections.length}</div>
          <span style={{ fontSize: 12 }}>
            {showTodaysCollections
              ? 'Hide list ↑'
              : `Balance > ₹${COLLECTIONS_BALANCE_THRESHOLD.toLocaleString()} →`}
          </span>
        </div>
      </div>

      {showTodaysCollections && (
        <div className="card table-scroll">
          <div
            className="page-header"
            style={{
              marginBottom: 12,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: 12
            }}
          >
            <div>
              <h1 style={{ fontSize: 16 }}>Hostel Fee Overdue Alarms and Friendly Reminders</h1>
              <p>
                Residents whose current outstanding balance exceeds ₹
                {COLLECTIONS_BALANCE_THRESHOLD.toLocaleString()} — follow up for collection.
              </p>
            </div>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
              <input
                type="email"
                className="input"
                placeholder="Recipient email"
                value={reminderEmail}
                onChange={(e) => setReminderEmail(e.target.value)}
                style={{ width: 220 }}
              />
              <button className="btn btn-primary btn-sm" onClick={sendRemindersEmail}>
                Send
              </button>
            </div>
          </div>
          {todaysCollections.length === 0 ? (
            <div className="empty-state">
              Nobody has an outstanding balance above ₹
              {COLLECTIONS_BALANCE_THRESHOLD.toLocaleString()}.
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Flag</th>
                  <th>Next due</th>
                  <th>Name</th>
                  <th>Room</th>
                  <th>Bed</th>
                  <th>Rent</th>
                  <th>Balance</th>
                  <th>Min. amount to pay</th>
                  <th>Mobile</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {todaysCollections.map(
                  ({ resident: r, balance, due, flag, action, overdueDays, minDue }) => {
                    const flagColors: Record<string, { bg: string; text: string; dot: string }> = {
                      red: { bg: 'var(--danger-bg)', text: 'var(--danger)', dot: '🔴' },
                      orange: { bg: '#fff4e5', text: '#c2660c', dot: '🟠' },
                      yellow: { bg: '#fff9db', text: '#8a6d00', dot: '🟡' },
                      green: { bg: '#f0fdf4', text: '#16a34a', dot: '🟢' },
                      darkgreen: { bg: '#dcfce7', text: '#166534', dot: '🟢' }
                    }
                    const c = flagColors[flag]
                    return (
                      <tr key={r.id} style={{ background: c.bg }}>
                        <td>{c.dot}</td>
                        <td>{due}</td>
                        <td>{r.name}</td>
                        <td>{r.roomNum}</td>
                        <td>{r.bedNum ?? '—'}</td>
                        <td>{r.rentAmount ? `₹${r.rentAmount}` : '—'}</td>
                        <td>{balance ? `₹${Math.round(balance).toLocaleString()}` : '—'}</td>
                        <td style={{ fontWeight: 600 }}>
                          {/* Reminders (dark green): next month's rent, not yet due.
                            Alarms (green/yellow/orange/red): full rent if last
                            month was fully unpaid, or just the remaining
                            partial amount if some of it was already paid. */}
                          {minDue ? `₹${Math.round(minDue).toLocaleString()}` : '—'}
                        </td>
                        <td>{r.mobileNumber || '—'}</td>
                        <td style={{ color: c.text, fontWeight: 600 }}>
                          {action}
                          {overdueDays > 0 && ` (${overdueDays}d)`}
                        </td>
                      </tr>
                    )
                  }
                )}
              </tbody>
            </table>
          )}
        </div>
      )}

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="page-header" style={{ marginBottom: 0 }}>
            <h1 style={{ fontSize: 16 }}>Vacancies by sharing type</h1>
          </div>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => setShowVacancies(!showVacancies)}
          >
            {showVacancies ? 'Hide vacancies' : 'Show vacancies'}
          </button>
        </div>

        <div className="stat-grid" style={{ marginTop: 16, marginBottom: 0 }}>
          {vacancyBySharing.length === 0 ? (
            <div className="empty-state">No vacant beds right now.</div>
          ) : (
            vacancyBySharing.map((group) => (
              <div className="stat-card" key={group.capacity}>
                <div className="label">{group.capacity}-sharing</div>
                <div className="value">{group.totalVacantBeds}</div>
                <span className="hint">
                  vacant bed{group.totalVacantBeds === 1 ? '' : 's'} across {group.rooms.length}{' '}
                  room
                  {group.rooms.length === 1 ? '' : 's'}
                </span>
                {group.totalVacatingBeds > 0 && (
                  <div style={{ marginTop: 4 }}>
                    <span className="hint" style={{ color: 'var(--primary)' }}>
                      + {group.totalVacatingBeds} vacating soon
                    </span>
                  </div>
                )}
              </div>
            ))
          )}
          {totalReservedByBookings > 0 && (
            <div className="stat-card">
              <div className="label">Booked beds</div>
              <div className="value">{totalReservedByBookings}</div>
              <span className="hint">
                advance paid, not yet moved in — {totalReservedByBookings} bed
                {totalReservedByBookings === 1 ? '' : 's'} reserved
              </span>
            </div>
          )}
        </div>

        {showVacancies && vacancyBySharing.length > 0 && (
          <div style={{ marginTop: 20 }}>
            {vacancyBySharing.map((group) => (
              <div key={group.capacity} style={{ marginBottom: 20 }}>
                <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 10 }}>
                  {group.capacity}-sharing
                </div>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))',
                    gap: 12
                  }}
                >
                  {group.rooms.map(({ room, allBeds }) => (
                    <div
                      key={room.id}
                      style={{
                        border: '1px solid var(--border)',
                        borderRadius: 12,
                        padding: 10
                      }}
                    >
                      <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 8 }}>
                        Room {room.roomNum}
                      </div>
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                          gap: 6
                        }}
                      >
                        {allBeds.map(({ bedNum, status, vacateDate }) => {
                          const color =
                            status === 'vacating'
                              ? 'var(--primary)'
                              : status === 'occupied'
                                ? 'var(--danger)'
                                : status === 'reserved'
                                  ? 'var(--warning)'
                                  : 'var(--success)'
                          const bg =
                            status === 'vacating'
                              ? 'var(--primary-bg)'
                              : status === 'occupied'
                                ? 'var(--danger-bg)'
                                : status === 'reserved'
                                  ? 'var(--warning-bg)'
                                  : 'var(--success-bg)'
                          const iconFilter =
                            status === 'vacating'
                              ? 'sepia(1) saturate(8) hue-rotate(190deg) brightness(0.9)'
                              : status === 'occupied'
                                ? 'sepia(1) saturate(8) hue-rotate(310deg) brightness(0.9)'
                                : status === 'reserved'
                                  ? 'sepia(1) saturate(6) hue-rotate(10deg) brightness(1)'
                                  : 'sepia(1) saturate(8) hue-rotate(80deg) brightness(0.9)'
                          return (
                            <div
                              key={bedNum}
                              style={{
                                background: bg,
                                border: `1px solid ${color}`,
                                borderRadius: 8,
                                padding: '4px 2px',
                                display: 'flex',
                                flexDirection: 'column',
                                alignItems: 'center',
                                gap: 2,
                                minWidth: 0
                              }}
                            >
                              <img
                                src={bedIcon}
                                alt="bed"
                                style={{
                                  width: '100%',
                                  maxWidth: 40,
                                  height: 28,
                                  objectFit: 'contain',
                                  filter: iconFilter
                                }}
                              />
                              <span
                                style={{
                                  fontSize: 10,
                                  fontWeight: 700,
                                  color,
                                  whiteSpace: 'nowrap'
                                }}
                              >
                                {status === 'reserved'
                                  ? 'Booked'
                                  : status === 'vacating'
                                    ? 'Vacating'
                                    : `Bed ${bedNum}`}
                              </span>
                              {status === 'vacating' && vacateDate && (
                                <span
                                  style={{
                                    fontSize: 9,
                                    color,
                                    whiteSpace: 'nowrap'
                                  }}
                                >
                                  {vacateDate}
                                </span>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {isMonthEndReminderDay() && (
        <div className="card" style={{ borderColor: 'var(--warning)' }}>
          The month is almost over — make sure this month's recurring bills are logged.{' '}
          <Link to="/checklist">Review checklist →</Link>
        </div>
      )}

      {pendingCount > 0 && (
        <div className="card" style={{ borderColor: 'var(--warning)' }}>
          <strong>{pendingCount}</strong> entr{pendingCount === 1 ? 'y' : 'ies'} waiting for
          approval. <Link to="/approvals">Review now →</Link>
        </div>
      )}
    </>
  )
}
