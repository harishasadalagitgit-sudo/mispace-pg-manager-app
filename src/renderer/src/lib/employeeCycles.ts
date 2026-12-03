// Employee salary/advance cycles — anchored to each employee's own joining
// date rather than calendar months, since employees join on different days
// and their pay cycles follow "the Nth of this month through the day
// before the Nth of next month," not the 1st-to-last-day calendar month
// used elsewhere in the app for resident rent.

export interface EmployeeSalaryCycle {
  index: number
  start: string // YYYY-MM-DD, inclusive
  end: string // YYYY-MM-DD, exclusive — the first day of the next cycle
  label: string
}

function toISODate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`
}

function shortLabel(d: Date): string {
  return d.toLocaleString('default', { day: 'numeric', month: 'short', year: 'numeric' })
}

// Every salary cycle for an employee from their joining date through
// whichever cycle contains `today`, oldest first. A cycle starting on a
// day-of-month that doesn't exist in the target month (e.g. joined the
// 31st, landing on a 30-day or February month) rolls over per JS Date's
// normal date-overflow behavior — same tradeoff made elsewhere in this
// app rather than hand-rolling calendar edge cases for a rare case.
export function employeeSalaryCycles(
  joiningDate: string,
  today: Date = new Date()
): EmployeeSalaryCycle[] {
  const join = new Date(joiningDate)
  if (isNaN(join.getTime())) return []
  const cycles: EmployeeSalaryCycle[] = []
  let index = 0
  // Safety valve — no employee's cycle list should ever need more than a
  // few hundred entries (~50 years), so this can't runaway on bad data.
  while (index < 600) {
    const start = new Date(join.getFullYear(), join.getMonth() + index, join.getDate())
    if (start.getTime() > today.getTime()) break
    const end = new Date(join.getFullYear(), join.getMonth() + index + 1, join.getDate())
    const endInclusive = new Date(end)
    endInclusive.setDate(endInclusive.getDate() - 1)
    cycles.push({
      index,
      start: toISODate(start),
      end: toISODate(end),
      label: `Cycle ${index + 1} (${shortLabel(start)} – ${shortLabel(endInclusive)})`
    })
    index++
  }
  return cycles
}

// Total of Salary-category `expenses` paid to an employee within one of
// their cycles, matched by recipient name (case-insensitive) — there's no
// employee-id link on expense records, so name is the only join available.
export function advancePaidInCycle(
  employeeName: string,
  cycle: EmployeeSalaryCycle,
  salaryExpenses: { recipient?: string; dateOfPayment?: string; amount?: number }[]
): number {
  const name = (employeeName || '').trim().toLowerCase()
  return salaryExpenses
    .filter(
      (e) =>
        (e.recipient || '').trim().toLowerCase() === name &&
        (e.dateOfPayment || '') >= cycle.start &&
        (e.dateOfPayment || '') < cycle.end
    )
    .reduce((sum, e) => sum + (e.amount || 0), 0)
}

// Total outstanding payment owed to an employee across EVERY cycle from
// their joining date through now — not just their current cycle. Each
// cycle's own shortfall (salary minus whatever was paid within that
// cycle's date window) carries forward and adds up, so an employee who
// was underpaid in an earlier cycle still shows that gap today, on top of
// whatever's owed for the current cycle.
export function cumulativeOutstandingPayment(
  employeeName: string,
  salary: number,
  cycles: EmployeeSalaryCycle[],
  salaryExpenses: { recipient?: string; dateOfPayment?: string; amount?: number }[]
): number {
  let owed = 0
  for (const cycle of cycles) {
    const paid = advancePaidInCycle(employeeName, cycle, salaryExpenses)
    owed += Math.max(0, (salary || 0) - paid)
  }
  return owed
}
