import { Fragment, useMemo, useState } from 'react'
import * as XLSX from 'xlsx'
import { NOT_ASSIGNED_BED, TEMPORARY_BED, formatBedNum } from '../lib/bed'
import { doc, setDoc, updateDoc } from 'firebase/firestore'
import { useSearchParams } from 'react-router-dom'
import { db } from '../lib/firebase'
import { useCollection } from '../hooks/useCollection'
import {
  Booking,
  WebsiteEmployee,
  WebsiteEnquiry,
  WebsiteExpense,
  WebsiteIncomingPayment,
  WebsiteResident,
  WebsiteRoom
} from '../lib/types'
import {
  calculateOutstandingBalance,
  monthlyPaymentStatus,
  nextDueDate,
  occupantsByRoomBed,
  OCTOBER_TRANSITION_DATE,
  paymentBelongsToResident
} from '../lib/rentCalc'
import { showToast } from '../lib/toast'
import { useAuth } from '../lib/auth'
import { buildGmailComposeUrl } from '../lib/gmail'
import { advancePaidInCycle, employeeSalaryCycles } from '../lib/employeeCycles'

type Tab = 'residents' | 'bookings' | 'rooms' | 'vacant' | 'employees' | 'enquiries'
const VALID_TABS: Tab[] = ['residents', 'bookings', 'rooms', 'vacant', 'employees', 'enquiries']

function todayISODate(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`
}

// A sheet cell's value as a trimmed string — dates come back from XLSX
// (with cellDates: true) as JS Date objects constructed from LOCAL
// timezone components (not UTC), so those are read back using local
// accessors and reformatted to "YYYY-MM-DD" to match how dates are stored
// in the database. Reading the UTC fields instead rolls the date back by
// one day in any timezone ahead of UTC (e.g. IST, AWST) — that's what
// caused DOB to falsely show as changed on every row.
function cellToString(value: unknown): string {
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(
      value.getDate()
    ).padStart(2, '0')}`
  }
  return String(value ?? '').trim()
}

// Fields that can legitimately hold multiple comma-separated phone
// numbers (e.g. "91234...,98765..."). If a spreadsheet app sees one of
// those and "helpfully" reinterprets it as a single number, the comma
// gets stripped and the digits concatenated into something with more
// precision than a float64 can hold — so the low-order digits silently
// zero out (e.g. "...615760" becomes "...600000"). That's data loss on
// the sheet's side, not a real edit, so it's never surfaced as one.
const MULTI_NUMBER_FIELD_HEADERS = new Set(['Mobile', 'WhatsApp', 'Emergency Contact'])

function looksLikeSpreadsheetNumberCorruption(
  header: string,
  rawValue: unknown,
  oldValue: string
): boolean {
  return (
    MULTI_NUMBER_FIELD_HEADERS.has(header) && typeof rawValue === 'number' && oldValue.includes(',')
  )
}

// Personal/contact columns residents are allowed to fill in on the shared
// sheet — room, bed, rent, balance, joining date, and security deposit are
// exported as read-only reference columns and never written back.
const RESIDENT_SHEET_EDITABLE_COLUMNS: { header: string; field: keyof WebsiteResident }[] = [
  { header: 'Mobile', field: 'mobileNumber' },
  { header: 'WhatsApp', field: 'whatsappNumber' },
  { header: 'DOB', field: 'dob' },
  { header: 'Address', field: 'permanentAddress' },
  { header: 'Company/College', field: 'currentWorkingCompanyOrCollege' },
  { header: 'Parents Info', field: 'parentsInformation' },
  { header: 'Emergency Contact', field: 'emergencyContact' },
  { header: 'Notes', field: 'specialNotes' }
]

const RESIDENTS_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/1Y_lRrgJO-lKat-A8nGrXvCN5BkUKtgJ_lfQo_PD6Ynk'

interface ResidentFieldChange {
  header: string
  oldValue: string
  newValue: string
}

interface ResidentFieldDiffGroup {
  residentId: string
  residentName: string
  roomNum: string
  changes: ResidentFieldChange[]
}

interface VacatedResidentRow {
  residentId: string
  name: string
  roomNum: string
}

interface MovedRoomRow {
  residentId: string
  name: string
  sheetRoomNum: string
  currentRoomNum: string
}

interface NewResidentRow {
  name: string
  roomNum: string
  bedNum: string
  mobile: string
  joiningDate: string
}

interface ResidentSheetComparison {
  fieldDiffs: ResidentFieldDiffGroup[]
  vacated: VacatedResidentRow[]
  movedRooms: MovedRoomRow[]
  newResidents: NewResidentRow[]
}

export default function Directory(): React.JSX.Element {
  const { role } = useAuth()
  const [searchParams] = useSearchParams()
  const {
    data: residents,
    loading: residentsLoading,
    refetch: refetchResidents
  } = useCollection<WebsiteResident>('residents')
  const {
    data: rooms,
    loading: roomsLoading,
    refetch: refetchRooms
  } = useCollection<WebsiteRoom>('rooms')
  const {
    data: employees,
    loading: employeesLoading,
    refetch: refetchEmployees
  } = useCollection<WebsiteEmployee>('employees')
  const {
    data: bookings,
    loading: bookingsLoading,
    refetch: refetchBookings
  } = useCollection<Booking>('bookings')
  const {
    data: enquiries,
    loading: enquiriesLoading,
    refetch: refetchEnquiries
  } = useCollection<WebsiteEnquiry>('enquiries')
  const { data: incomingPayments } = useCollection<WebsiteIncomingPayment>('incomingPayments')
  const { data: expenses } = useCollection<WebsiteExpense>('expenses')
  const [recalculating, setRecalculating] = useState(false)

  function refreshAll(): void {
    refetchResidents()
    refetchRooms()
    refetchEmployees()
    refetchBookings()
    refetchEnquiries()
    showToast('Refreshed from database')
  }

  const requestedTab = searchParams.get('tab')
  let initialTab = VALID_TABS.includes(requestedTab as Tab) ? (requestedTab as Tab) : 'residents'
  if (initialTab === 'employees' && role !== 'admin') initialTab = 'residents'
  const [tab, setTab] = useState<Tab>(initialTab)
  const [search, setSearch] = useState('')
  const [showContacted, setShowContacted] = useState(false)
  const [showAllResidents, setShowAllResidents] = useState(false)
  const [showSalaryTotal, setShowSalaryTotal] = useState(false)
  // Per-employee selected salary cycle (each employee's cycles are anchored
  // to their own joining date, so they don't share a common calendar month)
  // — keyed by employee id, undefined means "use their current cycle".
  const [employeeCycleIndex, setEmployeeCycleIndex] = useState<Record<string, number>>({})
  const [showEstimatedIncome, setShowEstimatedIncome] = useState(false)
  const [showResidentPayments, setShowResidentPayments] = useState(false)
  const [paymentViewMode, setPaymentViewMode] = useState<'rentMonth' | 'paymentDate'>('rentMonth')
  const [showBalanceDueByMonth, setShowBalanceDueByMonth] = useState(false)
  const [balanceDueMonth, setBalanceDueMonth] = useState(() => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  })
  const [balanceDueRange, setBalanceDueRange] = useState('')
  const [shareFilter, setShareFilter] = useState<number | 'all'>('all')
  const [sheetComparison, setSheetComparison] = useState<ResidentSheetComparison | null>(null)
  const [comparingSheet, setComparingSheet] = useState(false)

  const sortedRooms = useMemo(
    () => [...rooms].sort((a, b) => Number(a.roomNum) - Number(b.roomNum)),
    [rooms]
  )

  const roomCapacityByNum = useMemo(
    () => new Map(rooms.map((r) => [r.roomNum, r.capacity || 6])),
    [rooms]
  )
  const roomCountByCapacity = useMemo(() => {
    const counts = new Map<number, number>()
    rooms.forEach((r) => {
      const capacity = r.capacity || 6
      counts.set(capacity, (counts.get(capacity) || 0) + 1)
    })
    return counts
  }, [rooms])
  const roomCountByCapacityAndAc = useMemo(() => {
    const counts = new Map<string, number>()
    rooms.forEach((r) => {
      const capacity = r.capacity || 6
      const key = `${capacity}-${r.isAc || false}`
      counts.set(key, (counts.get(key) || 0) + 1)
    })
    return counts
  }, [rooms])
  const roomNumsByCapacity = useMemo(() => {
    const map = new Map<number, string[]>()
    rooms.forEach((r) => {
      const capacity = r.capacity || 6
      map.set(capacity, [...(map.get(capacity) || []), r.roomNum])
    })
    map.forEach((list) => list.sort((a, b) => Number(a) - Number(b)))
    return map
  }, [rooms])
  const matchesShareFilter = (roomNum: string | undefined): boolean =>
    shareFilter === 'all' || (roomCapacityByNum.get(roomNum || '') || 6) === shareFilter

  const filteredResidents = useMemo(() => {
    const q = search.trim().toLowerCase()
    return residents
      .filter((r) => showAllResidents || (r.balanceAmount || 0) > 0)
      .filter((r) => matchesShareFilter(r.roomNum))
      .filter(
        (r) =>
          !q ||
          r.name?.toLowerCase().includes(q) ||
          r.roomNum?.includes(q) ||
          r.mobileNumber?.includes(q)
      )
      .sort((a, b) => Number(a.roomNum) - Number(b.roomNum))
  }, [residents, search, showAllResidents, shareFilter, roomCapacityByNum])

  // Always across every resident with a balance, independent of the
  // search box / "show all" toggle — a stable running total.
  const residentsWithBalance = useMemo(
    () => residents.filter((r) => (r.balanceAmount || 0) > 0),
    [residents]
  )
  const totalOutstandingBalance = residentsWithBalance.reduce(
    (sum, r) => sum + (r.balanceAmount || 0),
    0
  )

  // Estimated rent income based on current room occupancy — every currently
  // occupied bed counts as the full standard rate for its room's sharing
  // type + A/C status (no proration for new joiners, no averaging — every
  // bed in a group is worth exactly the same, fixed amount). Grouped by
  // capacity AND A/C status since rooms of the same sharing type charge
  // different rent depending on whether they're A/C. Sums each resident's
  // own billed rentAmount (not a standard rate card) so this reflects what
  // will actually be collected, including negotiated/legacy rates that
  // differ from the standard sharing-type price.
  const estimatedIncomeByType = useMemo(() => {
    const roomCapacityByNum = new Map(rooms.map((r) => [r.roomNum, r.capacity || 6]))
    const roomIsAcByNum = new Map(rooms.map((r) => [r.roomNum, r.isAc || false]))
    const groups = new Map<
      string,
      { capacity: number; isAc: boolean; count: number; total: number }
    >()
    residents.forEach((r) => {
      const capacity = roomCapacityByNum.get(r.roomNum) || 6
      const isAc = roomIsAcByNum.get(r.roomNum) || false
      const key = `${capacity}-${isAc}`
      const g = groups.get(key) || { capacity, isAc, count: 0, total: 0 }
      g.count += 1
      g.total += r.rentAmount || 0
      groups.set(key, g)
    })
    return Array.from(groups.values()).sort(
      (a, b) => a.capacity - b.capacity || Number(a.isAc) - Number(b.isAc)
    )
  }, [residents, rooms])
  const estimatedIncomeTotal = estimatedIncomeByType.reduce((sum, g) => sum + g.total, 0)
  const estimatedIncomeOccupiedBeds = estimatedIncomeByType.reduce((sum, g) => sum + g.count, 0)

  // The last 3 months plus the current month — the window resident payment
  // status is tracked over.
  // Recomputed on every render (not memoized against a frozen mount-time
  // date) so the 4-month window keeps rolling forward correctly even if
  // this page is left open across a month boundary during a long session.
  const now = new Date()
  const paymentMonths = Array.from({ length: 4 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - (3 - i), 1)
    return {
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
      label: d.toLocaleString('default', { month: 'long' })
    }
  })

  // Per resident, how much rent was covered for every month from their join
  // date through today (not just paymentMonths — monthlyPaymentStatus
  // covers their whole history, so any month key can be looked up from it,
  // which is what the "balance due by month" dropdown below relies on).
  // Tracked two ways so the "By rent month" / "By payment date" toggle can
  // switch instantly:
  //  - byRentMonth: every "Hostel Resident Monthly" payment ever recorded
  //    for this resident, summed into one total and applied month by month
  //    from their join date forward (see monthlyPaymentStatus) — this
  //    deliberately ignores which individual rentMonth note is on which
  //    entry, since that's manually typed at entry time and easy to
  //    mis-pick; the total paid is what actually determines how many
  //    months are covered.
  //  - byPaymentDate: how much money actually arrived in each calendar
  //    month (WebsiteIncomingPayment.paymentDate) — a late August payment
  //    entered in September lands in September here, not August.
  // These can disagree (advance or late payments), which is exactly why
  // both views exist.
  const allResidentRentStatus = useMemo(() => {
    const occupants = occupantsByRoomBed(residents)
    return residents.map((r) => {
      const rentPayments = incomingPayments.filter(
        (p) =>
          p.paymentType === 'Hostel Resident Monthly' &&
          (p.amount || 0) > 0 &&
          paymentBelongsToResident(p, r, occupants)
      )
      const totalRentPaid = rentPayments.reduce((sum, p) => sum + (p.amount || 0), 0)
      const byRentMonth = monthlyPaymentStatus(
        r.rentAmount || 0,
        r.joiningDate || '',
        totalRentPaid
      )
      const byPaymentDate = new Map<string, number>()
      for (const p of rentPayments) {
        const key = (p.paymentDate || '').slice(0, 7)
        if (!key) continue
        byPaymentDate.set(key, (byPaymentDate.get(key) || 0) + (p.amount || 0))
      }
      return { resident: r, byRentMonth, byPaymentDate }
    })
  }, [residents, incomingPayments])

  const residentPaymentRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    const rows = allResidentRentStatus
      .filter(
        ({ resident: r }) =>
          !q ||
          r.name?.toLowerCase().includes(q) ||
          r.roomNum?.includes(q) ||
          r.mobileNumber?.includes(q)
      )
      .sort(
        (a, b) =>
          Number(a.resident.roomNum) - Number(b.resident.roomNum) ||
          Number(a.resident.bedNum) - Number(b.resident.bedNum)
      )
    // Marks the first row of each room so the table below can merge the
    // room number visually (blank it out on later rows in the same group)
    // and draw a divider between rooms.
    return rows.map((row, i) => ({
      ...row,
      isNewRoom: i === 0 || row.resident.roomNum !== rows[i - 1].resident.roomNum
    }))
  }, [allResidentRentStatus, search])

  // Every month from now back 11 months — the range the "balance due by
  // month" dropdown lets staff pick from.
  const balanceDueMonthOptions = Array.from({ length: 12 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1)
    return {
      key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
      label: d.toLocaleString('default', { month: 'long', year: 'numeric' })
    }
  })

  // Preset "balance" (amount still owed) thresholds for the balance-due-by-month
  // filter — each is an open-ended "at least this much" cutoff, not a range.
  const BALANCE_DUE_RANGE_OPTIONS = [
    { key: 'above-500', label: 'Above ₹500', min: 500 },
    { key: 'above-1000', label: 'Above ₹1,000', min: 1000 },
    { key: 'above-2000', label: 'Above ₹2,000', min: 2000 },
    { key: 'above-3000', label: 'Above ₹3,000', min: 3000 },
    { key: 'above-4000', label: 'Above ₹4,000', min: 4000 },
    { key: 'above-5000', label: 'Above ₹5,000', min: 5000 },
    { key: 'above-6000', label: 'Above ₹6,000', min: 6000 }
  ]

  // Residents who still owe something for the selected month specifically
  // (due > covered for that one month) — pulled straight from each
  // resident's full monthlyPaymentStatus history, so this works for any
  // month, not just the paymentMonths window shown in the table above.
  // Optionally narrowed to only those whose remaining balance for that
  // month is at least the chosen threshold, to triage the largest dues first.
  //
  // For Oct 2026 onward, "owed" switches from that single month's shortfall
  // to the real cumulative outstanding balance as of the end of the
  // selected month, per the preOctoberOutstandingBalance-based model in
  // calculateOutstandingBalance (rentCalc.ts) — matching what the resident's
  // live balanceAmount now reflects. June–Sept months are untouched.
  const residentsWithBalanceForMonth = useMemo(() => {
    if (!balanceDueMonth) return []
    const range = BALANCE_DUE_RANGE_OPTIONS.find((r) => r.key === balanceDueRange)
    const isPostOctober = balanceDueMonth >= OCTOBER_TRANSITION_DATE.slice(0, 7)
    const occupants = occupantsByRoomBed(residents)
    return allResidentRentStatus
      .map(({ resident: r, byRentMonth }) => {
        const status = byRentMonth.get(balanceDueMonth)
        if (!status) return null
        let paidAmount = status.amount
        let owed = status.due - status.amount
        if (isPostOctober) {
          const [y, m] = balanceDueMonth.split('-').map(Number)
          const asOfMonthEnd = new Date(y, m - 1, 1)
          const rentPayments = incomingPayments.filter(
            (p) =>
              p.paymentType === 'Hostel Resident Monthly' &&
              paymentBelongsToResident(p, r, occupants)
          )
          const paidLifetime = rentPayments.reduce((sum, p) => sum + (p.amount || 0), 0)
          const paidSinceOctoberThroughMonth = rentPayments
            .filter(
              (p) =>
                (p.paymentDate || '') >= OCTOBER_TRANSITION_DATE &&
                (p.paymentDate || '').slice(0, 7) <= balanceDueMonth
            )
            .reduce((sum, p) => sum + (p.amount || 0), 0)
          owed = calculateOutstandingBalance(
            r.rentAmount || 0,
            r.joiningDate || '',
            r.preOctoberOutstandingBalance || 0,
            paidLifetime,
            paidSinceOctoberThroughMonth,
            asOfMonthEnd
          )
          paidAmount = rentPayments
            .filter((p) => (p.paymentDate || '').slice(0, 7) === balanceDueMonth)
            .reduce((sum, p) => sum + (p.amount || 0), 0)
        }
        if (owed <= 0.5) return null
        return { resident: r, due: status.due, paidAmount, owed }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .filter((row) => !range || row.owed >= range.min)
      .sort((a, b) => Number(a.resident.roomNum) - Number(b.resident.roomNum))
  }, [allResidentRentStatus, residents, incomingPayments, balanceDueMonth, balanceDueRange])

  const pendingBookings = useMemo(
    () =>
      bookings
        .filter((b) => b.status === 'pending')
        .sort((a, b) => a.expectedJoiningDate.localeCompare(b.expectedJoiningDate)),
    [bookings]
  )

  const filteredBookings = useMemo(() => {
    const q = search.trim().toLowerCase()
    return pendingBookings
      .filter((b) => matchesShareFilter(b.roomNum))
      .filter(
        (b) =>
          !q ||
          b.name?.toLowerCase().includes(q) ||
          b.roomNum?.includes(q) ||
          b.mobileNumber?.includes(q)
      )
  }, [pendingBookings, search, shareFilter, roomCapacityByNum])

  const filteredRooms = useMemo(() => {
    const q = search.trim().toLowerCase()
    return sortedRooms
      .filter((r) => matchesShareFilter(r.roomNum))
      .filter((r) => !q || r.roomNum.includes(q))
  }, [sortedRooms, search, shareFilter, roomCapacityByNum])

  const vacatingResidentsByRoom = useMemo(() => {
    const map = new Map<string, { bedNum: number; name: string; expectedVacateDate: string }[]>()
    residents
      .filter((r) => r.isVacating)
      .forEach((r) => {
        const list = map.get(r.roomNum) || []
        list.push({
          bedNum: r.bedNum ?? 0,
          name: r.name,
          expectedVacateDate: r.expectedVacateDate || ''
        })
        map.set(r.roomNum, list)
      })
    return map
  }, [residents])

  const vacantRooms = useMemo(() => {
    return sortedRooms
      .map((room) => {
        const occupiedBeds = new Set(
          residents.filter((r) => r.roomNum === room.roomNum).map((r) => r.bedNum)
        )
        const reservedBeds = new Set(
          pendingBookings.filter((b) => b.roomNum === room.roomNum).map((b) => b.bedNum)
        )
        const vacantBedNums = Array.from({ length: room.capacity || 6 }, (_, i) => i + 1).filter(
          (b) => !occupiedBeds.has(b) && !reservedBeds.has(b)
        )
        const reservedBedNums = Array.from({ length: room.capacity || 6 }, (_, i) => i + 1).filter(
          (b) => reservedBeds.has(b)
        )
        const vacatingBeds = vacatingResidentsByRoom.get(room.roomNum) || []
        return { room, vacantBedNums, reservedBedNums, vacatingBeds }
      })
      .filter(
        ({ vacantBedNums, vacatingBeds }) => vacantBedNums.length > 0 || vacatingBeds.length > 0
      )
  }, [sortedRooms, residents, pendingBookings, vacatingResidentsByRoom])

  const filteredVacantRooms = useMemo(() => {
    const q = search.trim().toLowerCase()
    return vacantRooms
      .filter(({ room }) => matchesShareFilter(room.roomNum))
      .filter(({ room }) => !q || room.roomNum.includes(q))
  }, [vacantRooms, search, shareFilter, roomCapacityByNum])

  // Live vacant-bed count per sharing type, for the enquiry Reply email.
  const vacancyCountsBySharing = useMemo(() => {
    const vacantByCapacity = new Map<number, number>()
    vacantRooms.forEach(({ room, vacantBedNums }) => {
      const capacity = room.capacity || 6
      vacantByCapacity.set(capacity, (vacantByCapacity.get(capacity) || 0) + vacantBedNums.length)
    })
    const allCapacities = new Set(sortedRooms.map((r) => r.capacity || 6))
    return Array.from(allCapacities)
      .sort((a, b) => a - b)
      .map((capacity) => ({ capacity, count: vacantByCapacity.get(capacity) || 0 }))
  }, [vacantRooms, sortedRooms])

  const filteredEmployees = useMemo(() => {
    const q = search.trim().toLowerCase()
    return employees
      .filter(
        (e) =>
          !q ||
          e.name?.toLowerCase().includes(q) ||
          e.role?.toLowerCase().includes(q) ||
          e.mobileNumber?.includes(q)
      )
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [employees, search])

  // Every employee's salary cycles, keyed by employee id — each cycle runs
  // from their own joining day-of-month through the day before that same
  // day next month (see employeeCycles.ts), not a shared calendar month,
  // since employees join on different dates. Only Salary-category
  // `expenses` (expenseType === 'Employee Salaries') count toward advance
  // paid in a cycle — an employee's stored `advanceAmount` field is never
  // used here, since it's a single running total, not cycle-scoped.
  const salaryExpenses = useMemo(
    () => expenses.filter((e) => e.expenseType === 'Employee Salaries'),
    [expenses]
  )
  const employeeCyclesById = useMemo(() => {
    const map = new Map<string, ReturnType<typeof employeeSalaryCycles>>()
    for (const e of employees) {
      map.set(e.id, e.joiningDate ? employeeSalaryCycles(e.joiningDate) : [])
    }
    return map
  }, [employees])

  // Net salary still owed for an employee's CURRENT cycle (salary minus
  // advance already paid toward that cycle), across active employees only.
  const totalSalariesToPay = employees
    .filter((e) => e.status === 'active')
    .reduce((sum, e) => {
      const cycles = employeeCyclesById.get(e.id) || []
      const currentCycle = cycles[cycles.length - 1]
      if (!currentCycle) return sum
      const advancePaid = advancePaidInCycle(e.name, currentCycle, salaryExpenses)
      return sum + Math.max(0, (e.salary || 0) - advancePaid)
    }, 0)

  const filteredEnquiries = useMemo(() => {
    const q = search.trim().toLowerCase()
    return enquiries
      .filter(
        (e) =>
          e.status === 'Pending' ||
          e.status === 'Elapsed' ||
          (showContacted && e.status === 'Contacted')
      )
      .filter(
        (e) =>
          !q ||
          e.name?.toLowerCase().includes(q) ||
          e.email?.toLowerCase().includes(q) ||
          e.phone?.includes(q)
      )
      .sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1))
  }, [enquiries, search, showContacted])

  async function changeCapacity(roomNum: string, newCapacity: number): Promise<void> {
    try {
      await setDoc(doc(db, 'rooms', roomNum), { capacity: newCapacity }, { merge: true })
      showToast(`Room ${roomNum} capacity set to ${newCapacity}`)
    } catch (err) {
      console.error(err)
      showToast('Failed to update capacity: ' + (err as Error).message, 'error')
    }
  }

  async function changeIsAc(roomNum: string, newIsAc: boolean): Promise<void> {
    try {
      await setDoc(doc(db, 'rooms', roomNum), { isAc: newIsAc }, { merge: true })
      showToast(`Room ${roomNum} set to ${newIsAc ? 'A/C' : 'Non-A/C'}`)
    } catch (err) {
      console.error(err)
      showToast('Failed to update A/C status: ' + (err as Error).message, 'error')
    }
  }

  // Recomputes every resident's balanceAmount from scratch — their frozen
  // preOctoberOutstandingBalance snapshot, plus one full calendar month's
  // rent per month since the Oct 1 transition (or their own join date, if
  // later), minus rent actually paid since that transition (same formula
  // used on income approval) — fixes drift from historical data corrections.
  async function recalculateBalances(): Promise<void> {
    setRecalculating(true)
    try {
      let updated = 0
      const occupants = occupantsByRoomBed(residents)
      for (const r of residents) {
        if (!r.joiningDate) continue
        const rentPayments = incomingPayments.filter(
          (p) =>
            p.paymentType === 'Hostel Resident Monthly' && paymentBelongsToResident(p, r, occupants)
        )
        const paidLifetime = rentPayments.reduce((sum, p) => sum + (p.amount || 0), 0)
        const paidSinceOctober = rentPayments
          .filter((p) => (p.paymentDate || '') >= OCTOBER_TRANSITION_DATE)
          .reduce((sum, p) => sum + (p.amount || 0), 0)
        const correctBalance = calculateOutstandingBalance(
          r.rentAmount || 0,
          r.joiningDate,
          r.preOctoberOutstandingBalance || 0,
          paidLifetime,
          paidSinceOctober
        )
        if (correctBalance !== (r.balanceAmount || 0)) {
          await updateDoc(doc(db, 'residents', r.id), { balanceAmount: correctBalance })
          updated++
        }
      }
      showToast(
        updated > 0
          ? `Recalculated ${updated} resident balance${updated === 1 ? '' : 's'}`
          : 'All balances already correct'
      )
    } catch (err) {
      console.error(err)
      showToast('Failed to recalculate balances: ' + (err as Error).message, 'error')
    } finally {
      setRecalculating(false)
    }
  }

  // Exports every resident (ignoring the search, sharing-type, and
  // show-all-residents filters), room-wise.
  async function exportResidents(): Promise<void> {
    if (residents.length === 0) {
      showToast('No residents loaded yet — click Refresh and try again', 'error')
      return
    }
    const allResidentsByRoom = [...residents].sort((a, b) => Number(a.roomNum) - Number(b.roomNum))
    const rows = allResidentsByRoom.map((r) => {
      const row: Record<string, string | number> = {
        Room: r.roomNum,
        Bed: r.bedNum ?? '',
        Name: r.name,
        'Joining Date': r.joiningDate || '',
        'Next Due': r.joiningDate ? nextDueDate(r.joiningDate) : '',
        'Security Deposit': r.securityDeposit || 0
      }
      for (const { header, field } of RESIDENT_SHEET_EDITABLE_COLUMNS) {
        const value = r[field]
        row[header] = typeof value === 'string' || typeof value === 'number' ? value || '' : ''
      }
      // Last column, kept for matching rows back to a resident when
      // comparing an updated sheet — it's the only stable match key, so
      // it stays visible rather than removed (marking it hidden via
      // ws['!cols'] corrupted rendering in Excel/Numbers on real data).
      row['Resident ID (do not edit)'] = r.id
      return row
    })
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.json_to_sheet(rows)
    XLSX.utils.book_append_sheet(wb, ws, 'Residents')
    const buffer = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
    const result = await window.api.exportBinary(
      new Uint8Array(buffer),
      `residents-${todayISODate()}.xlsx`
    )
    if (result.ok) showToast(`Saved to ${result.path}`)
  }

  // Read-only comparison between the database and a residents sheet
  // downloaded back after residents filled it in (e.g. from Google
  // Sheets) — never writes anything; any database update is made by hand
  // on the actual resident record. Rows are matched to a resident by the
  // "Resident ID (do not edit)" column from the export, and sorted into:
  //  - fieldDiffs: personal/contact columns that changed for a matched
  //    resident (room, bed, rent, balance, joining date, and security
  //    deposit are ignored here even if the sheet shows different values)
  //  - vacated: a row has an ID that no longer matches any resident — they
  //    were in the database when the sheet was made, but aren't now
  //  - movedRooms: a matched resident's sheet-recorded room differs from
  //    their current database room
  //  - newResidents: a row has no ID at all but has a name — someone added
  //    it directly in the sheet for a person not yet in the database
  async function compareResidentsSheet(): Promise<void> {
    const file = await window.api.importBinary()
    if (!file.ok || !file.data) return
    setComparingSheet(true)
    try {
      // cellDates: true so a date-like column (e.g. DOB) that Excel/Sheets
      // auto-converted to a real date cell — which happens to every such
      // column across the whole file the moment it's re-saved, not just
      // the row someone actually edited — comes back as a JS Date we can
      // reformat to "YYYY-MM-DD" instead of a serial number or a
      // locale-formatted string that would never match the stored value.
      const wb = XLSX.read(file.data, { type: 'array', cellDates: true })
      const sheet = wb.Sheets[wb.SheetNames[0]]
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' })

      const fieldDiffsByResident = new Map<string, ResidentFieldDiffGroup>()
      const vacated: VacatedResidentRow[] = []
      const movedRooms: MovedRoomRow[] = []
      const newResidents: NewResidentRow[] = []

      for (const row of rows) {
        const id = cellToString(row['Resident ID (do not edit)'])
        const name = cellToString(row['Name'])
        const sheetRoomNum = cellToString(row['Room'])

        if (!id) {
          if (name) {
            newResidents.push({
              name,
              roomNum: sheetRoomNum,
              bedNum: cellToString(row['Bed']),
              mobile: cellToString(row['Mobile']),
              joiningDate: cellToString(row['Joining Date'])
            })
          }
          continue
        }

        const resident = residents.find((r) => r.id === id)
        if (!resident) {
          vacated.push({ residentId: id, name: name || '(unnamed)', roomNum: sheetRoomNum })
          continue
        }

        if (sheetRoomNum && sheetRoomNum !== resident.roomNum) {
          movedRooms.push({
            residentId: resident.id,
            name: resident.name,
            sheetRoomNum,
            currentRoomNum: resident.roomNum
          })
        }

        for (const { header, field } of RESIDENT_SHEET_EDITABLE_COLUMNS) {
          const rawValue = row[header]
          const newValue = cellToString(rawValue)
          const oldValue = String(resident[field] || '').trim()
          if (newValue === oldValue) continue
          if (looksLikeSpreadsheetNumberCorruption(header, rawValue, oldValue)) continue
          const group =
            fieldDiffsByResident.get(resident.id) ||
            ({
              residentId: resident.id,
              residentName: resident.name,
              roomNum: resident.roomNum,
              changes: []
            } as ResidentFieldDiffGroup)
          group.changes.push({ header, oldValue, newValue })
          fieldDiffsByResident.set(resident.id, group)
        }
      }

      const fieldDiffs = Array.from(fieldDiffsByResident.values())
      setSheetComparison({ fieldDiffs, vacated, movedRooms, newResidents })
      if (
        fieldDiffs.length === 0 &&
        vacated.length === 0 &&
        movedRooms.length === 0 &&
        newResidents.length === 0
      ) {
        showToast('No differences found — sheet matches the database')
      }
    } catch (err) {
      console.error(err)
      showToast('Failed to compare sheet: ' + (err as Error).message, 'error')
    } finally {
      setComparingSheet(false)
    }
  }

  // Writes one resident's approved personal/contact changes (from the
  // "Changed info" section of a sheet comparison) to their actual record,
  // then removes that resident's row from the comparison so the list
  // reflects what's still pending.
  async function approveFieldDiffs(group: ResidentFieldDiffGroup): Promise<void> {
    const patch: Record<string, string> = {}
    for (const change of group.changes) {
      const column = RESIDENT_SHEET_EDITABLE_COLUMNS.find((c) => c.header === change.header)
      if (column) patch[column.field] = change.newValue
    }
    try {
      await updateDoc(doc(db, 'residents', group.residentId), patch)
      setSheetComparison((prev) =>
        prev
          ? {
              ...prev,
              fieldDiffs: prev.fieldDiffs.filter((g) => g.residentId !== group.residentId)
            }
          : prev
      )
      showToast(`Updated ${group.residentName}`)
    } catch (err) {
      console.error(err)
      showToast('Failed to update resident: ' + (err as Error).message, 'error')
    }
  }

  async function changeEnquiryStatus(
    enquiryId: string,
    status: WebsiteEnquiry['status']
  ): Promise<void> {
    try {
      await updateDoc(doc(db, 'enquiries', enquiryId), { status })
      showToast('Enquiry status updated')
    } catch (err) {
      console.error(err)
      showToast('Failed to update status: ' + (err as Error).message, 'error')
    }
  }

  function formatVacancyTable(rows: { capacity: number; count: number }[]): string {
    const header = ['Sharing Type', 'Vacant Beds']
    const dataRows = rows.map((r) => [`${r.capacity}-share`, String(r.count)])
    const colWidths = header.map((h, i) => Math.max(h.length, ...dataRows.map((r) => r[i].length)))
    const formatRow = (cols: string[]): string =>
      cols
        .map((c, i) => c.padEnd(colWidths[i] + 4))
        .join('')
        .trimEnd()
    const separator = colWidths.map((w) => '-'.repeat(w)).join('    ')
    return [formatRow(header), separator, ...dataRows.map(formatRow)].join('\n')
  }

  function sendEnquiryReply(en: WebsiteEnquiry): void {
    const to = en.email?.trim()
    if (!to) {
      showToast('This enquiry has no email address to reply to', 'error')
      return
    }
    const dateStr = new Date().toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'long',
      year: 'numeric'
    })
    const subject = 'Current Vacancies at MiSpace PG'
    const body = [
      `Hi ${en.name || 'there'},`,
      '',
      `Thank you for your enquiry. Here are the current vacancies as of ${dateStr}:`,
      '',
      formatVacancyTable(vacancyCountsBySharing),
      '',
      'Please let us know if you would like to proceed.',
      '',
      'Regards,',
      'MiSpace PG'
    ].join('\n')
    window.open(buildGmailComposeUrl({ to, subject, body }), '_blank')
  }

  return (
    <>
      <div className="page-header">
        <h1>Directory</h1>
        <p>Live lookup from the website database — residents, rooms, and employees.</p>
      </div>

      <div className="filter-bar card">
        <div className="form-field">
          <label>View</label>
          <select value={tab} onChange={(e) => setTab(e.target.value as Tab)}>
            <option value="residents">Residents</option>
            <option value="bookings">Bookings (not moved in)</option>
            <option value="rooms">Rooms</option>
            <option value="vacant">Vacant rooms</option>
            {role === 'admin' && <option value="employees">Employees</option>}
            <option value="enquiries">Enquiries</option>
          </select>
        </div>
        <div className="form-field">
          <label>SharingType</label>
          <select
            value={shareFilter}
            onChange={(e) =>
              setShareFilter(e.target.value === 'all' ? 'all' : Number(e.target.value))
            }
          >
            <option value="all">All sharing</option>
            {[1, 2, 3, 4, 5, 6].map((n) => {
              const count = roomCountByCapacity.get(n) || 0
              return (
                <option key={n} value={n}>
                  {n === 1 ? 'Single share' : `${n}-share`} ({count} room{count === 1 ? '' : 's'})
                </option>
              )
            })}
          </select>
        </div>
        <div className="form-field" style={{ flex: 1 }}>
          <label>Search</label>
          <input
            placeholder={
              tab === 'rooms' || tab === 'vacant' ? 'Room number…' : 'Name, role, mobile…'
            }
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        {tab === 'residents' && (
          <button
            className="btn btn-secondary"
            onClick={() => setShowAllResidents(!showAllResidents)}
          >
            {showAllResidents ? 'Show only pending balance' : 'Show all residents'}
          </button>
        )}
        {tab === 'residents' && (
          <button
            className="btn btn-secondary"
            onClick={recalculateBalances}
            disabled={recalculating}
          >
            {recalculating ? 'Recalculating…' : 'Recalculate balances'}
          </button>
        )}
        {tab === 'residents' && role === 'admin' && (
          <button
            className="btn btn-secondary"
            onClick={() => setShowEstimatedIncome(!showEstimatedIncome)}
          >
            {showEstimatedIncome ? 'Hide estimated income' : 'Show estimated income'}
          </button>
        )}
        {tab === 'residents' && (
          <button
            className="btn btn-secondary"
            onClick={() => setShowResidentPayments(!showResidentPayments)}
          >
            {showResidentPayments ? 'Hide resident payments' : 'Show resident payments'}
          </button>
        )}
        {tab === 'residents' && (
          <button
            className="btn btn-secondary"
            onClick={() => setShowBalanceDueByMonth(!showBalanceDueByMonth)}
          >
            {showBalanceDueByMonth ? 'Hide balance due by month' : 'Show balance due by month'}
          </button>
        )}
        {tab === 'residents' && (
          <button className="btn btn-secondary" onClick={exportResidents}>
            Export residents
          </button>
        )}
        {tab === 'residents' && role === 'admin' && (
          <button
            className="btn btn-secondary"
            onClick={() => window.open(RESIDENTS_SHEET_URL, '_blank')}
          >
            Open Google Sheet
          </button>
        )}
        {tab === 'residents' && role === 'admin' && (
          <button
            className="btn btn-secondary"
            onClick={compareResidentsSheet}
            disabled={comparingSheet}
          >
            {comparingSheet ? 'Comparing…' : 'Show differences'}
          </button>
        )}
        {tab === 'employees' && role === 'admin' && (
          <button
            className="btn btn-secondary"
            onClick={() => setShowSalaryTotal(!showSalaryTotal)}
          >
            {showSalaryTotal ? 'Hide salaries total' : 'Show salaries total'}
          </button>
        )}
        {tab === 'enquiries' && (
          <button className="btn btn-secondary" onClick={() => setShowContacted(!showContacted)}>
            {showContacted ? 'Hide contacted' : 'Show contacted too'}
          </button>
        )}
        <button
          className="btn btn-secondary"
          onClick={refreshAll}
          disabled={
            residentsLoading ||
            roomsLoading ||
            employeesLoading ||
            bookingsLoading ||
            enquiriesLoading
          }
        >
          Refresh
        </button>
      </div>

      {shareFilter !== 'all' ? (
        <div className="card" style={{ borderColor: 'var(--primary)' }}>
          <strong>{roomCountByCapacity.get(shareFilter) || 0}</strong> room
          {(roomCountByCapacity.get(shareFilter) || 0) === 1 ? '' : 's'} of{' '}
          <strong>{shareFilter === 1 ? 'Single share' : `${shareFilter}-share`}</strong> type.
          {(roomNumsByCapacity.get(shareFilter) || []).length > 0 && (
            <>
              {' '}
              Room{(roomNumsByCapacity.get(shareFilter) || []).length === 1 ? '' : 's'}:{' '}
              {(roomNumsByCapacity.get(shareFilter) || []).join(', ')}
            </>
          )}
        </div>
      ) : (
        <div className="card" style={{ borderColor: 'var(--primary)' }}>
          <div className="page-header" style={{ marginBottom: 0 }}>
            <h1 style={{ fontSize: 16 }}>Rooms by sharing type</h1>
          </div>
          <div className="stat-grid" style={{ marginTop: 16, marginBottom: 0 }}>
            {[1, 2, 3, 4, 5, 6].flatMap((n) =>
              [false, true]
                .map((isAc) => ({
                  isAc,
                  count: roomCountByCapacityAndAc.get(`${n}-${isAc}`) || 0
                }))
                .filter(({ count }) => count > 0)
                .map(({ isAc, count }) => (
                  <div className="stat-card" key={`${n}-${isAc}`}>
                    <div className="label">
                      {n === 1 ? 'Single share' : `${n}-share`} · {isAc ? 'A/C' : 'Non-A/C'}
                    </div>
                    <div className="value">{count}</div>
                    <span className="hint">room{count === 1 ? '' : 's'}</span>
                  </div>
                ))
            )}
          </div>
        </div>
      )}

      {tab === 'residents' && residentsWithBalance.length > 0 && (
        <div className="card" style={{ borderColor: 'var(--danger)' }}>
          ⚠ <strong>{residentsWithBalance.length}</strong> resident
          {residentsWithBalance.length === 1 ? '' : 's'} owe a total of{' '}
          <strong>₹{Math.round(totalOutstandingBalance).toLocaleString()}</strong> in outstanding
          rent balance.
        </div>
      )}

      {tab === 'residents' && showEstimatedIncome && (
        <div className="card" style={{ borderColor: 'var(--success)' }}>
          <div style={{ marginBottom: estimatedIncomeByType.length > 0 ? 10 : 0 }}>
            Estimated monthly rent income from <strong>{estimatedIncomeOccupiedBeds}</strong>{' '}
            occupied bed{estimatedIncomeOccupiedBeds === 1 ? '' : 's'}:{' '}
            <strong>₹{estimatedIncomeTotal.toLocaleString()}</strong>
          </div>
          {estimatedIncomeByType.map((g) => (
            <div
              key={`${g.capacity}-${g.isAc}`}
              style={{ fontSize: 13, color: 'var(--text-muted)' }}
            >
              {g.capacity}-sharing ({g.isAc ? 'A/C' : 'Non-A/C'}): {g.count} bed
              {g.count === 1 ? '' : 's'}, total ₹{g.total.toLocaleString()}
            </div>
          ))}
        </div>
      )}

      {tab === 'residents' && showResidentPayments && (
        <div className="card table-scroll">
          <div
            className="page-header"
            style={{
              marginBottom: 12,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start'
            }}
          >
            <div>
              <h1 style={{ fontSize: 16 }}>Resident payments</h1>
              <p>
                {paymentViewMode === 'rentMonth'
                  ? 'Whether each month\'s rent is covered, carrying forward any surplus from a payment that covered more than one month. "NR" means they weren\'t a resident yet that month.'
                  : 'Which calendar month the money actually arrived in — a late payment lands in the month it was received, not the month it was for.'}
              </p>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                className={`btn btn-sm ${paymentViewMode === 'rentMonth' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setPaymentViewMode('rentMonth')}
              >
                By rent month
              </button>
              <button
                className={`btn btn-sm ${paymentViewMode === 'paymentDate' ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setPaymentViewMode('paymentDate')}
              >
                By payment date
              </button>
            </div>
          </div>
          {residentPaymentRows.length === 0 ? (
            <div className="empty-state">No residents match this search.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Room-Bed</th>
                  <th>Date of Joining</th>
                  {paymentMonths.map((m) => (
                    <th key={m.key}>{m.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {residentPaymentRows.map(
                  ({ resident: r, byRentMonth, byPaymentDate, isNewRoom }) => (
                    <Fragment key={r.id}>
                      {isNewRoom && (
                        <tr>
                          <td
                            colSpan={3 + paymentMonths.length}
                            style={{
                              background: 'var(--bg)',
                              fontWeight: 700,
                              fontSize: 12.5
                            }}
                          >
                            Room {r.roomNum || '—'}
                          </td>
                        </tr>
                      )}
                      <tr>
                        <td>{r.name}</td>
                        <td>
                          {r.roomNum || '—'}-
                          {r.bedNum === TEMPORARY_BED || r.bedNum === NOT_ASSIGNED_BED
                            ? formatBedNum(r.bedNum)
                            : (r.bedNum ?? '—')}
                        </td>
                        <td>{r.joiningDate || '—'}</td>
                        {paymentMonths.map((m) => {
                          const joinMonth = r.joiningDate ? r.joiningDate.slice(0, 7) : ''
                          const notResidentYet = joinMonth && m.key < joinMonth
                          const rentMonthCell = byRentMonth.get(m.key)
                          const amount = Math.round(
                            paymentViewMode === 'rentMonth'
                              ? rentMonthCell?.amount || 0
                              : byPaymentDate.get(m.key) || 0
                          )
                          const due = Math.round(
                            paymentViewMode === 'rentMonth' ? rentMonthCell?.due || 0 : 0
                          )
                          const paid =
                            paymentViewMode === 'rentMonth'
                              ? rentMonthCell?.paid || false
                              : amount > 0
                          return (
                            <td
                              key={m.key}
                              style={{
                                color: notResidentYet
                                  ? 'var(--text-muted)'
                                  : paid
                                    ? 'var(--success)'
                                    : 'var(--danger)',
                                fontWeight: 700
                              }}
                            >
                              {notResidentYet ? (
                                'NR'
                              ) : (
                                <>
                                  ₹{amount.toLocaleString()}
                                  {paymentViewMode === 'rentMonth' && due > 0 && (
                                    <div
                                      style={{
                                        fontSize: 11,
                                        fontWeight: 400,
                                        color: 'var(--text-muted)'
                                      }}
                                    >
                                      of ₹{due.toLocaleString()} due
                                    </div>
                                  )}
                                </>
                              )}
                            </td>
                          )
                        })}
                      </tr>
                    </Fragment>
                  )
                )}
              </tbody>
            </table>
          )}
        </div>
      )}

      {tab === 'residents' && showBalanceDueByMonth && (
        <div className="card">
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
              <h1 style={{ fontSize: 16 }}>Balance due by month</h1>
              <p>Residents who haven't paid the full amount for the selected month.</p>
            </div>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <div className="form-field" style={{ minWidth: 180 }}>
                <label>Month</label>
                <select
                  value={balanceDueMonth}
                  onChange={(e) => setBalanceDueMonth(e.target.value)}
                >
                  {balanceDueMonthOptions.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-field" style={{ minWidth: 160 }}>
                <label>Balance</label>
                <select
                  value={balanceDueRange}
                  onChange={(e) => setBalanceDueRange(e.target.value)}
                >
                  <option value="">Any amount</option>
                  {BALANCE_DUE_RANGE_OPTIONS.map((range) => (
                    <option key={range.key} value={range.key}>
                      {range.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
          {residentsWithBalanceForMonth.length === 0 ? (
            <div className="empty-state">Everyone's paid in full for this month.</div>
          ) : (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Room</th>
                    <th>Bed</th>
                    <th>Due</th>
                    <th>Paid</th>
                    <th>Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {residentsWithBalanceForMonth.map(({ resident: r, due, paidAmount, owed }) => (
                    <tr key={r.id}>
                      <td>{r.name}</td>
                      <td>{r.roomNum || '—'}</td>
                      <td>{r.bedNum ?? '—'}</td>
                      <td>₹{Math.round(due).toLocaleString()}</td>
                      <td>₹{Math.round(paidAmount).toLocaleString()}</td>
                      <td style={{ color: 'var(--danger)', fontWeight: 700 }}>
                        ₹{Math.round(owed).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {tab === 'residents' && sheetComparison && (
        <div className="card" style={{ borderColor: 'var(--primary)' }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 12
            }}
          >
            <strong>Sheet comparison</strong>
            <button className="btn btn-secondary btn-sm" onClick={() => setSheetComparison(null)}>
              Dismiss
            </button>
          </div>

          {sheetComparison.vacated.length === 0 &&
          sheetComparison.movedRooms.length === 0 &&
          sheetComparison.newResidents.length === 0 &&
          sheetComparison.fieldDiffs.length === 0 ? (
            <div className="empty-state">No differences found — sheet matches the database.</div>
          ) : (
            <>
              {sheetComparison.vacated.length > 0 && (
                <div style={{ marginBottom: 16 }}>
                  <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>
                    Vacated ({sheetComparison.vacated.length}) — in the sheet but no longer a
                    resident
                  </div>
                  <table>
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Room (from sheet)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sheetComparison.vacated.map((v) => (
                        <tr key={v.residentId}>
                          <td>{v.name}</td>
                          <td>{v.roomNum || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {sheetComparison.movedRooms.length > 0 && (
                <div style={{ marginBottom: 16 }}>
                  <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>
                    Moved rooms ({sheetComparison.movedRooms.length})
                  </div>
                  <table>
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Sheet room</th>
                        <th>Current room</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sheetComparison.movedRooms.map((m) => (
                        <tr key={m.residentId}>
                          <td>{m.name}</td>
                          <td>{m.sheetRoomNum}</td>
                          <td>{m.currentRoomNum}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {sheetComparison.newResidents.length > 0 && (
                <div style={{ marginBottom: 16 }}>
                  <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>
                    New in sheet ({sheetComparison.newResidents.length}) — no Resident ID, not yet
                    in the database
                  </div>
                  <table>
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Room</th>
                        <th>Bed</th>
                        <th>Mobile</th>
                        <th>Joining Date</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sheetComparison.newResidents.map((n, i) => (
                        <tr key={i}>
                          <td>{n.name}</td>
                          <td>{n.roomNum || '—'}</td>
                          <td>{n.bedNum || '—'}</td>
                          <td>{n.mobile || '—'}</td>
                          <td>{n.joiningDate || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {sheetComparison.fieldDiffs.length > 0 && (
                <div>
                  <div style={{ fontWeight: 700, fontSize: 13, marginBottom: 6 }}>
                    Changed info ({sheetComparison.fieldDiffs.length})
                  </div>
                  <table>
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Room</th>
                        <th>Changed attributes</th>
                        {role === 'admin' && <th></th>}
                      </tr>
                    </thead>
                    <tbody>
                      {sheetComparison.fieldDiffs.map((g) => (
                        <tr key={g.residentId}>
                          <td>{g.residentName}</td>
                          <td>{g.roomNum}</td>
                          <td>
                            {g.changes
                              .map(
                                (c) => `${c.header}: ${c.oldValue || '—'} → ${c.newValue || '—'}`
                              )
                              .join('; ')}
                          </td>
                          {role === 'admin' && (
                            <td>
                              <button
                                className="btn btn-primary btn-sm"
                                onClick={() => approveFieldDiffs(g)}
                              >
                                Approve
                              </button>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === 'employees' && role === 'admin' && showSalaryTotal && (
        <div className="card" style={{ borderColor: 'var(--warning)' }}>
          Total outstanding payment (active employees, net of advance already paid toward their
          current salary cycle): <strong>₹{totalSalariesToPay.toLocaleString()}</strong>
        </div>
      )}

      <div className="card table-scroll">
        {tab === 'residents' && (
          <h2 style={{ fontSize: 16, marginTop: 0, marginBottom: 12 }}>Residents</h2>
        )}
        {tab === 'residents' &&
          (residentsLoading ? (
            <div className="empty-state">Loading…</div>
          ) : filteredResidents.length === 0 ? (
            <div className="empty-state">
              {showAllResidents
                ? 'No residents match this search.'
                : 'No residents with a pending balance match this search.'}
            </div>
          ) : (
            (() => {
              const byRoom = new Map<string, typeof filteredResidents>()
              filteredResidents.forEach((r) => {
                const key = r.roomNum || 'Unassigned'
                byRoom.set(key, [...(byRoom.get(key) || []), r])
              })
              const groups = Array.from(byRoom.entries()).sort(([a], [b]) => {
                const an = Number(a)
                const bn = Number(b)
                if (isNaN(an) || isNaN(bn)) return a.localeCompare(b)
                return an - bn
              })

              return groups.map(([roomNum, rows]) => (
                <div key={roomNum} style={{ marginBottom: 18 }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      background: 'var(--bg-secondary, #f1f2f4)',
                      borderRadius: 8,
                      padding: '8px 12px',
                      marginBottom: 8,
                      fontWeight: 700,
                      fontSize: 13
                    }}
                  >
                    <span>Room {roomNum}</span>
                    <span>
                      {rows.length} resident{rows.length === 1 ? '' : 's'}
                    </span>
                  </div>
                  <table>
                    <thead>
                      <tr>
                        <th>Name</th>
                        <th>Bed</th>
                        <th>Mobile</th>
                        <th>Joining date</th>
                        <th>Rent</th>
                        <th>Balance</th>
                        <th>Next due</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.id}>
                          <td>{r.name}</td>
                          <td>{r.bedNum ?? '—'}</td>
                          <td>{r.mobileNumber || '—'}</td>
                          <td>{r.joiningDate || '—'}</td>
                          <td>{r.rentAmount ? `₹${r.rentAmount}` : '—'}</td>
                          <td>{r.balanceAmount ? `₹${Math.round(r.balanceAmount)}` : '—'}</td>
                          <td>{r.joiningDate ? nextDueDate(r.joiningDate) : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))
            })()
          ))}

        {tab === 'bookings' &&
          (bookingsLoading ? (
            <div className="empty-state">Loading…</div>
          ) : filteredBookings.length === 0 ? (
            <div className="empty-state">
              Nobody booked and waiting to move in. Admins can add a booking from the Bookings page.
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Room</th>
                  <th>Bed</th>
                  <th>Mobile</th>
                  <th>Expected joining</th>
                  <th>Advance paid</th>
                  <th>Rent</th>
                </tr>
              </thead>
              <tbody>
                {filteredBookings.map((b) => (
                  <tr key={b.id}>
                    <td>{b.name}</td>
                    <td>{b.roomNum || '—'}</td>
                    <td>{b.bedNum ?? '—'}</td>
                    <td>{b.mobileNumber || '—'}</td>
                    <td>{b.expectedJoiningDate}</td>
                    <td>{b.advanceAmount ? `₹${b.advanceAmount}` : '—'}</td>
                    <td>{b.rentAmount ? `₹${b.rentAmount}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}

        {tab === 'rooms' &&
          (roomsLoading ? (
            <div className="empty-state">Loading…</div>
          ) : filteredRooms.length === 0 ? (
            <div className="empty-state">No rooms match this search.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Room</th>
                  <th>Occupied</th>
                  <th>Capacity</th>
                  <th>A/C</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredRooms.map((r) => (
                  <tr key={r.id}>
                    <td>{r.roomNum}</td>
                    <td>{r.occupiedCount}</td>
                    <td>
                      {role === 'admin' ? (
                        <select
                          value={r.capacity}
                          onChange={(e) => changeCapacity(r.roomNum, Number(e.target.value))}
                        >
                          {[1, 2, 3, 4, 5, 6].map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </select>
                      ) : (
                        r.capacity
                      )}
                    </td>
                    <td>
                      {role === 'admin' ? (
                        <select
                          value={r.isAc ? 'ac' : 'nonac'}
                          onChange={(e) => changeIsAc(r.roomNum, e.target.value === 'ac')}
                        >
                          <option value="ac">A/C</option>
                          <option value="nonac">Non-A/C</option>
                        </select>
                      ) : r.isAc ? (
                        'A/C'
                      ) : (
                        'Non-A/C'
                      )}
                    </td>
                    <td>{r.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}

        {tab === 'vacant' &&
          (roomsLoading ? (
            <div className="empty-state">Loading…</div>
          ) : filteredVacantRooms.length === 0 ? (
            <div className="empty-state">No vacant beds right now.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Room</th>
                  <th>Capacity</th>
                  <th>Occupied</th>
                  <th>Reserved (booked)</th>
                  <th>Vacant beds</th>
                  <th>Vacating</th>
                </tr>
              </thead>
              <tbody>
                {filteredVacantRooms.map(
                  ({ room, vacantBedNums, reservedBedNums, vacatingBeds }) => (
                    <tr key={room.id}>
                      <td>{room.roomNum}</td>
                      <td>{room.capacity || 6}</td>
                      <td>{room.occupiedCount}</td>
                      <td>
                        {reservedBedNums.length > 0
                          ? reservedBedNums.map((b) => `Bed ${b}`).join(', ')
                          : '—'}
                      </td>
                      <td>
                        {vacantBedNums.length > 0
                          ? vacantBedNums.map((b) => `Bed ${b}`).join(', ')
                          : '—'}
                      </td>
                      <td style={{ color: 'var(--primary)' }}>
                        {vacatingBeds.length > 0
                          ? vacatingBeds
                              .map(
                                (v) =>
                                  `Bed ${v.bedNum} — ${v.name}${
                                    v.expectedVacateDate ? ` (${v.expectedVacateDate})` : ''
                                  }`
                              )
                              .join(', ')
                          : '—'}
                      </td>
                    </tr>
                  )
                )}
              </tbody>
            </table>
          ))}

        {tab === 'employees' &&
          role === 'admin' &&
          (employeesLoading ? (
            <div className="empty-state">Loading…</div>
          ) : filteredEmployees.length === 0 ? (
            <div className="empty-state">No employees match this search.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Role</th>
                  <th>Type</th>
                  <th>Mobile</th>
                  <th>Status</th>
                  <th>Joining date</th>
                  <th>Salary</th>
                  <th>Salary cycle</th>
                  <th>Advance paid</th>
                  <th>Outstanding payment</th>
                </tr>
              </thead>
              <tbody>
                {filteredEmployees.map((e) => {
                  const cycles = employeeCyclesById.get(e.id) || []
                  const selectedIndex = employeeCycleIndex[e.id] ?? cycles.length - 1
                  const cycle = cycles[selectedIndex]
                  const advancePaid = cycle ? advancePaidInCycle(e.name, cycle, salaryExpenses) : 0
                  return (
                    <tr key={e.id} style={{ opacity: e.status === 'inactive' ? 0.55 : 1 }}>
                      <td>{e.name}</td>
                      <td>{e.role}</td>
                      <td>{e.employmentType}</td>
                      <td>{e.mobileNumber || '—'}</td>
                      <td>{e.status}</td>
                      <td>{e.joiningDate || '—'}</td>
                      <td>{e.salary ? `₹${e.salary}` : '—'}</td>
                      <td>
                        {cycles.length === 0 ? (
                          '—'
                        ) : (
                          <select
                            value={selectedIndex}
                            onChange={(ev) =>
                              setEmployeeCycleIndex((prev) => ({
                                ...prev,
                                [e.id]: Number(ev.target.value)
                              }))
                            }
                          >
                            {cycles.map((c) => (
                              <option key={c.index} value={c.index}>
                                {c.label}
                              </option>
                            ))}
                          </select>
                        )}
                      </td>
                      <td>{advancePaid ? `₹${advancePaid.toLocaleString()}` : '—'}</td>
                      <td>₹{Math.max(0, (e.salary || 0) - advancePaid).toLocaleString()}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          ))}

        {tab === 'enquiries' &&
          (enquiriesLoading ? (
            <div className="empty-state">Loading…</div>
          ) : filteredEnquiries.length === 0 ? (
            <div className="empty-state">No enquiries match this search.</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Email</th>
                  <th>Phone</th>
                  <th>College/Company</th>
                  <th>Expected joining</th>
                  <th>Sharing interest</th>
                  <th>Submitted</th>
                  <th>Status</th>
                  <th>Reply</th>
                </tr>
              </thead>
              <tbody>
                {filteredEnquiries.map((en) => (
                  <tr key={en.id}>
                    <td>{en.name}</td>
                    <td>{en.email || '—'}</td>
                    <td>{en.phone || '—'}</td>
                    <td>{en.companyCollege || '—'}</td>
                    <td>{en.expectedJoiningDate || '—'}</td>
                    <td>{en.sharingInterest}</td>
                    <td>{en.submittedAt ? new Date(en.submittedAt).toLocaleDateString() : '—'}</td>
                    <td>
                      {role === 'admin' ? (
                        <select
                          value={en.status}
                          onChange={(e) =>
                            changeEnquiryStatus(en.id, e.target.value as WebsiteEnquiry['status'])
                          }
                        >
                          {(['Pending', 'Contacted', 'Elapsed', 'Closed'] as const).map((s) => (
                            <option key={s} value={s}>
                              {s}
                            </option>
                          ))}
                        </select>
                      ) : (
                        en.status
                      )}
                    </td>
                    <td>
                      <button
                        className="btn btn-secondary btn-sm"
                        disabled={!en.email}
                        onClick={() => sendEnquiryReply(en)}
                      >
                        Reply
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
      </div>
    </>
  )
}
