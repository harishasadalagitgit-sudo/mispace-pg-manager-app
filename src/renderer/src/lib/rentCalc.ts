// Billing cycle = calendar month (the 1st through the last day of that
// month — 28/29 in Feb, 30 in Apr/Jun/Sep/Nov, 31 in the rest). Rent for a
// month becomes due in full the moment that month starts (or, for a
// resident's first month, the moment they join) — never gradually as the
// month elapses.
//
// Balances are computed from the resident's TOTAL "Hostel Resident
// Monthly" payments, not from which individual calendar month each
// payment happens to be labeled for (DeskIncomeEntry.rentMonth / the
// "Rent month: YYYY-MM" note) — that label is manually typed at entry
// time and is exactly the kind of thing that gets mis-picked. Instead the
// total is walked month by month from the join month through today's,
// filling each month's due (prorated for the join month, flat after that)
// in calendar order before the remainder carries forward — so what's
// actually owed is driven by the total paid and the join date alone.

// Standard monthly rent by room sharing type and A/C status. Used only for
// forecasting (estimated income) — actual billed rent per resident lives on
// WebsiteResident.rentAmount and can differ (negotiated rates, legacy
// pricing, etc.), so this table is never used to override real billing.
const RENT_RATE_TABLE: Record<number, { ac: number; nonAc: number }> = {
  1: { nonAc: 24000, ac: 28000 },
  2: { nonAc: 13000, ac: 15000 },
  3: { nonAc: 9500, ac: 12500 },
  4: { nonAc: 7500, ac: 10000 },
  5: { nonAc: 6500, ac: 8000 },
  6: { nonAc: 6000, ac: 7000 }
}

// The standard rent for a room's sharing type/A/C status, or null if that
// capacity isn't in the rate table (e.g. >6-sharing) — callers should fall
// back to the resident's actual rentAmount in that case.
export function standardRentFor(capacity: number, isAc: boolean): number | null {
  const rates = RENT_RATE_TABLE[capacity]
  if (!rates) return null
  return isAc ? rates.ac : rates.nonAc
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month + 1, 0).getDate()
}

function formatISODate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`
}

function monthKey(year: number, month: number): string {
  return `${year}-${String(month + 1).padStart(2, '0')}`
}

// What a resident owes for one specific calendar month — prorated by
// days-remaining/days-in-month if it's their join month, a full month
// otherwise.
function monthDue(rentAmount: number, join: Date, year: number, month: number): number {
  const isJoinMonth = year === join.getFullYear() && month === join.getMonth()
  if (!isJoinMonth) return rentAmount
  const dim = daysInMonth(year, month)
  return (rentAmount * (dim - join.getDate() + 1)) / dim
}

// Every current resident's name + joiningDate, grouped by "roomNum-bedNum"
// — used by paymentBelongsToResident to tell whether a room+bed's current
// occupant's own tenancy already accounts for a given payment date. A
// room+bed can (briefly, or due to bad data) have more than one resident
// attached, so each key maps to a list.
export function occupantsByRoomBed(
  residents: { roomNum?: string; bedNum?: number; name?: string; joiningDate?: string }[]
): Map<string, { name: string; joiningDate?: string }[]> {
  const map = new Map<string, { name: string; joiningDate?: string }[]>()
  for (const r of residents) {
    const key = `${r.roomNum}-${r.bedNum}`
    if (!map.has(key)) map.set(key, [])
    map.get(key)!.push({ name: (r.name || '').trim().toLowerCase(), joiningDate: r.joiningDate })
  }
  return map
}

// A payment dated up to this many days before a resident's joiningDate
// still counts as their own advance rent (paid ahead of move-in), as long
// as it's also tagged with their name — see the room+bed branch below.
const ADVANCE_PAYMENT_GRACE_DAYS = 5

// Whether a "Hostel Resident Monthly" payment should count toward this
// resident's history. Matched by current room+bed OR by name — a resident
// who has since moved rooms still has old payments stamped with their
// previous room/bed, so room+bed alone would silently drop that history.
//
// Two safeguards keep that fallback from over-matching, each scoped to the
// branch it protects:
//  - Direct room+bed match: a resident can't have paid rent before THEY
//    joined that slot — unless it's within ADVANCE_PAYMENT_GRACE_DAYS and
//    tagged with their own name, which covers residents who pay rent a
//    few days ahead of actually moving in. Beyond that grace window (or
//    without a name match), it's excluded: without this, matching a
//    resident's own current room+bed would keep matching the PREVIOUS
//    occupant's old payments forever after that room/bed gets reused.
//    (resident.joiningDate here reflects when this resident took this
//    slot — which is exactly the slot being checked, so it's the right
//    bound. It must NOT also gate the name-fallback branch below: a moved
//    resident's payment from a former room is, by definition, dated
//    before they joined their *current* slot, and blocking on that would
//    drop it right back out.)
//  - Name fallback: only trusted when the payment's room+bed isn't already
//    accounted for by ITS OWN current occupant's tenancy — i.e. the
//    payment's date falls before that occupant even joined. Room+bed
//    ownership always wins over a name match: if the payment's room+bed
//    belongs, at that date, to someone actually living there, it's almost
//    certainly that occupant's payment recorded with an imprecise or
//    coincidentally-shared name (e.g. "Satya" entered for a payment that
//    was really "G Satya Narayana"'s), not a different, differently-housed
//    person of a similar name. A slot that's vacant, or whose current
//    occupant joined AFTER the payment, is trusted — exactly the case of a
//    resident who's since moved on.
export function paymentBelongsToResident(
  payment: {
    roomNum?: string
    bedNum?: number
    residentName?: string
    paymentDate?: string
    active?: boolean
  },
  resident: { roomNum?: string; bedNum?: number; name?: string; joiningDate?: string },
  occupants: Map<string, { name: string; joiningDate?: string }[]>
): boolean {
  // Set false once the resident that made this payment has been marked
  // vacated. Missing on older records means active — checked as `!==
  // false`, not `=== true`, so nothing pre-existing silently drops out.
  if (payment.active === false) return false
  if (payment.roomNum === resident.roomNum && payment.bedNum === resident.bedNum) {
    if (resident.joiningDate && payment.paymentDate && payment.paymentDate < resident.joiningDate) {
      const residentName = (resident.name || '').trim().toLowerCase()
      const paymentName = (payment.residentName || '').trim().toLowerCase()
      const daysBefore =
        (new Date(resident.joiningDate).getTime() - new Date(payment.paymentDate).getTime()) /
        86400000
      const isOwnAdvance = paymentName === residentName && daysBefore <= ADVANCE_PAYMENT_GRACE_DAYS
      if (!isOwnAdvance) return false
    }
    return true
  }
  const residentName = (resident.name || '').trim().toLowerCase()
  const paymentName = (payment.residentName || '').trim().toLowerCase()
  if (paymentName !== residentName) return false
  const slotOccupants = occupants.get(`${payment.roomNum}-${payment.bedNum}`) || []
  const coveredByCurrentOccupant = slotOccupants.some(
    (o) => o.joiningDate && payment.paymentDate && payment.paymentDate >= o.joiningDate
  )
  if (coveredByCurrentOccupant) return false
  return true
}

export interface MonthlyRentStatus {
  due: number
  amount: number
  paid: boolean
}

// How much of each calendar month's rent was covered, from the resident's
// join month through `today` — ignores which specific month each payment
// was individually labeled for (that label is manually typed at entry time
// and is exactly the kind of thing that gets mis-picked), and instead
// treats every "Hostel Resident Monthly" payment ever recorded for this
// resident as one running total, applied month by month in calendar order
// starting from their join date. Each month "eats" the total up to its own
// due (prorated for the join month, flat after that) before the remainder
// carries forward to the next — so the total paid is what determines how
// many months are covered, regardless of which rentMonth note is attached
// to which individual entry.
export function monthlyPaymentStatus(
  rentAmount: number,
  joiningDate: string,
  totalPaid: number,
  today: Date = new Date()
): Map<string, MonthlyRentStatus> {
  const result = new Map<string, MonthlyRentStatus>()
  if (!joiningDate) return result
  const rent = rentAmount || 0
  if (rent <= 0) return result
  const join = new Date(joiningDate)
  if (isNaN(join.getTime())) return result

  let remaining = totalPaid || 0
  let year = join.getFullYear()
  let month = join.getMonth()
  const endMonthIndex = today.getFullYear() * 12 + today.getMonth()
  while (year * 12 + month <= endMonthIndex) {
    const due = monthDue(rent, join, year, month)
    const amount = Math.min(remaining, due)
    result.set(monthKey(year, month), { due, amount, paid: amount >= due })
    remaining -= amount
    month += 1
    if (month > 11) {
      month = 0
      year += 1
    }
  }
  return result
}

// A resident's total outstanding balance as of `today` — sum of every
// month's shortfall (due minus covered) from monthlyPaymentStatus.
export function calculateResidentBalance(
  rentAmount: number,
  joiningDate: string,
  totalPaid: number,
  today: Date = new Date()
): number {
  let owed = 0
  for (const { due, amount } of monthlyPaymentStatus(
    rentAmount,
    joiningDate,
    totalPaid,
    today
  ).values()) {
    owed += due - amount
  }
  // Rounded to the nearest rupee — the underlying math is exact but
  // prorated join-month division (rent * days / daysInMonth) routinely
  // produces fractions of a paisa that are meaningless to show or store.
  return Math.round(Math.max(0, owed))
}

// Oct 1, 2026 — the fixed cutover point for calculateOutstandingBalance.
// From this date on, a resident's running balance is no longer replayed
// from their full lifetime payment history; it starts instead from their
// manually-entered preOctoberOutstandingBalance snapshot. Exported as an
// ISO string too, for callers that need to filter payments by date
// (paymentDate/date fields are stored as "YYYY-MM-DD" strings).
export const OCTOBER_TRANSITION_DATE = '2026-10-01'
const OCTOBER_TRANSITION = new Date(2026, 9, 1)

// Rent due from the October transition (or this resident's own join date,
// if they joined on/after it) through `today`, inclusive — a flat full
// month for October and every month after, prorated only for a resident
// whose own join date falls after the transition (same proration monthDue
// always applies to a real join month). Passing `start` itself as the
// "join" reference to monthDue means October gets no proration when the
// resident joined earlier (day 1 of the month prorates to the full amount
// anyway), while a genuine post-transition join date prorates correctly.
function dueSinceOctober(rentAmount: number, joiningDate: string, today: Date): number {
  const join = joiningDate ? new Date(joiningDate) : null
  const start = join && join.getTime() > OCTOBER_TRANSITION.getTime() ? join : OCTOBER_TRANSITION
  if (start.getTime() > today.getTime()) return 0
  let total = 0
  let year = start.getFullYear()
  let month = start.getMonth()
  const endMonthIndex = today.getFullYear() * 12 + today.getMonth()
  while (year * 12 + month <= endMonthIndex) {
    total += monthDue(rentAmount, start, year, month)
    month += 1
    if (month > 11) {
      month = 0
      year += 1
    }
  }
  return total
}

// A resident's current outstanding balance — the two-part model. Before
// the Oct 1 transition, behaves exactly as calculateResidentBalance always
// has (replays the resident's full lifetime payment history from their
// join date) — nothing changes until the calendar actually reaches
// October, so calling this early (e.g. today) doesn't wipe out balances
// with a preOctoberOutstandingBalance that isn't the real current amount
// yet. From Oct 1 on, it switches over: their frozen
// preOctoberOutstandingBalance snapshot, plus every full month's rent due
// since the transition (or their own join date, whichever is later),
// minus whatever they've actually paid since the transition.
// monthlyPaymentStatus/calculateResidentBalance stay as they are for
// historical per-month views (e.g. "Balance due by month"), which keep
// replaying full payment history for any month, before or after the
// transition — only the resident's live, stored balanceAmount switches
// models.
//
// A resident who joined on/after the transition simply has
// preOctoberOutstandingBalance = 0 — same post-transition formula, no
// special case needed.
export function calculateOutstandingBalance(
  rentAmount: number,
  joiningDate: string,
  preOctoberOutstandingBalance: number,
  totalPaidLifetime: number,
  totalPaidSinceOctober: number,
  today: Date = new Date()
): number {
  if (today.getTime() < OCTOBER_TRANSITION.getTime()) {
    return calculateResidentBalance(rentAmount, joiningDate, totalPaidLifetime, today)
  }
  const due = dueSinceOctober(rentAmount, joiningDate, today)
  const owed = (preOctoberOutstandingBalance || 0) + due - (totalPaidSinceOctober || 0)
  // Rounded to the nearest rupee — see calculateResidentBalance above for why.
  return Math.round(Math.max(0, owed))
}

// This calendar month's still-unpaid rent for a resident — a full month
// (or the prorated first-month share, if they joined this month), 0 if
// they haven't joined yet or it's already fully covered.
export function currentMonthRent(
  rentAmount: number,
  joiningDate: string,
  totalPaid: number,
  today: Date = new Date()
): number {
  const status = monthlyPaymentStatus(rentAmount, joiningDate, totalPaid, today).get(
    monthKey(today.getFullYear(), today.getMonth())
  )
  if (!status) return 0
  return Math.max(0, status.due - status.amount)
}

// The most recent due date on/before today — the joining date itself while
// still in the join month (that's when the prorated first month became
// owed), otherwise the 1st of the current month.
export function lastDueDate(joiningDate: string, today: Date = new Date()): string {
  const join = new Date(joiningDate)
  if (isNaN(join.getTime())) return ''
  if (join.getFullYear() === today.getFullYear() && join.getMonth() === today.getMonth()) {
    return formatISODate(join)
  }
  return formatISODate(new Date(today.getFullYear(), today.getMonth(), 1))
}

// Whole days between the resident's last due date and today — 0 if they're
// not actually behind (their balance is at most one month's rent, i.e. what
// they'd normally owe between now and their next due date).
export function daysOverdue(
  rentAmount: number,
  balanceAmount: number,
  joiningDate: string,
  today: Date = new Date()
): number {
  if (!(balanceAmount > (rentAmount || 0))) return 0
  const last = lastDueDate(joiningDate, today)
  if (!last) return 0
  const diffMs = today.getTime() - new Date(last).getTime()
  return Math.max(0, Math.round(diffMs / 86400000))
}

// The next due date — always the 1st of the month after today's, since a
// full month's rent is only ever owed on the 1st.
export function nextDueDate(joiningDate: string, today: Date = new Date()): string {
  const join = new Date(joiningDate)
  if (isNaN(join.getTime())) return ''
  return formatISODate(new Date(today.getFullYear(), today.getMonth() + 1, 1))
}
