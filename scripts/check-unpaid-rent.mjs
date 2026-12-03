// Reports every current resident who has not fully paid rent for a given
// calendar month (defaults to today's month), by reading live Firestore
// data directly — no Electron app needs to be running.
//
// Usage:
//   node scripts/check-unpaid-rent.mjs              # as of today
//   node scripts/check-unpaid-rent.mjs 2026-08-31    # as of a specific date
//
// Must be run from the project root so the `firebase` package resolves
// from node_modules.

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, collection, getDocs } from 'firebase/firestore'

// Reuse the existing client config from firebase.ts rather than duplicating
// the key into this script.
const firebaseTs = readFileSync(
  new URL('../src/renderer/src/lib/firebase.ts', import.meta.url),
  'utf8'
)
const configMatch = /const firebaseConfig = \{([\s\S]*?)\n\}/.exec(firebaseTs)
if (!configMatch) throw new Error('Could not find firebaseConfig in firebase.ts')
const firebaseConfig = {}
for (const line of configMatch[1].split('\n')) {
  const field = /^\s*(\w+):\s*'([^']*)'/.exec(line)
  if (field) firebaseConfig[field[1]] = field[2]
}

const app = initializeApp(firebaseConfig)
const db = getFirestore(app)

// --- ported from src/renderer/src/lib/rentCalc.ts ---
const RENT_MONTH_NOTE_PATTERN = /Rent month:\s*(\d{4}-\d{2})/
function extractRentMonth(notes) {
  const match = notes ? RENT_MONTH_NOTE_PATTERN.exec(notes) : null
  return match ? match[1] : ''
}
function daysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate()
}
function monthKey(year, month) {
  return `${year}-${String(month + 1).padStart(2, '0')}`
}
function monthDue(rentAmount, join, year, month) {
  const isJoinMonth = year === join.getFullYear() && month === join.getMonth()
  if (!isJoinMonth) return rentAmount
  const dim = daysInMonth(year, month)
  return (rentAmount * (dim - join.getDate() + 1)) / dim
}
function sumPaidByMonth(payments) {
  const map = new Map()
  for (const p of payments) {
    if (!/^\d{4}-\d{2}$/.test(p.rentMonth)) continue
    map.set(p.rentMonth, (map.get(p.rentMonth) || 0) + (p.amount || 0))
  }
  return map
}
function currentMonthRent(rentAmount, joiningDate, payments, today) {
  if (!joiningDate) return 0
  const rent = rentAmount || 0
  if (rent <= 0) return 0
  const join = new Date(joiningDate)
  if (isNaN(join.getTime())) return 0
  const endYear = today.getFullYear()
  const endMonth = today.getMonth()
  if (join.getFullYear() * 12 + join.getMonth() > endYear * 12 + endMonth) return 0

  const paid = sumPaidByMonth(payments)
  let carryover = 0
  let year = join.getFullYear()
  let month = join.getMonth()
  const endMonthIndex = endYear * 12 + endMonth
  while (year * 12 + month < endMonthIndex) {
    const due = monthDue(rent, join, year, month)
    const available = carryover + (paid.get(monthKey(year, month)) || 0)
    carryover = Math.max(0, available - due)
    month += 1
    if (month > 11) {
      month = 0
      year += 1
    }
  }

  const dueThisMonth = monthDue(rent, join, endYear, endMonth)
  const paidThisMonth = paid.get(monthKey(endYear, endMonth)) || 0
  return Math.max(0, dueThisMonth - carryover - paidThisMonth)
}
// --- end port ---

async function main() {
  const dateArg = process.argv[2]
  const today = dateArg ? new Date(dateArg) : new Date()
  if (isNaN(today.getTime())) {
    console.error(`Invalid date argument: ${dateArg}`)
    process.exit(1)
  }

  const residentsSnap = await getDocs(collection(db, 'residents'))
  const paymentsSnap = await getDocs(collection(db, 'incomingPayments'))

  const residents = residentsSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const payments = paymentsSnap.docs.map((d) => d.data())

  const results = []
  for (const r of residents) {
    if (!r.joiningDate) continue
    const join = new Date(r.joiningDate)
    if (isNaN(join.getTime())) continue
    if (join.getFullYear() * 12 + join.getMonth() > today.getFullYear() * 12 + today.getMonth()) {
      continue // hasn't joined yet as of the target month
    }
    const residentPayments = payments.filter(
      (p) =>
        p.roomNum === r.roomNum &&
        p.bedNum === r.bedNum &&
        p.paymentType === 'Hostel Resident Monthly'
    )
    const priorPayments = residentPayments.map((p) => ({
      rentMonth: extractRentMonth(p.notes),
      amount: p.amount || 0
    }))

    const unpaid = currentMonthRent(r.rentAmount || 0, r.joiningDate, priorPayments, today)

    // Most recent rent payment on record for this resident, cash or online,
    // regardless of which month it was labeled for.
    const lastPayment = residentPayments
      .filter((p) => p.paymentDate)
      .sort((a, b) => (a.paymentDate > b.paymentDate ? 1 : -1))
      .at(-1)

    results.push({
      name: r.name,
      roomNum: r.roomNum,
      bedNum: r.bedNum,
      joiningDate: r.joiningDate,
      rentAmount: r.rentAmount || 0,
      unpaidThisMonth: Math.round(unpaid * 100) / 100,
      lastPaidDate: lastPayment?.paymentDate || null,
      lastPaidAmount: lastPayment ? lastPayment.amount || 0 : null
    })
  }

  const unpaidResidents = results
    .filter((r) => r.unpaidThisMonth > 0)
    .sort((a, b) => a.roomNum.localeCompare(b.roomNum) || (a.bedNum || 0) - (b.bedNum || 0))

  const monthLabel = monthKey(today.getFullYear(), today.getMonth())
  const totalOutstanding = unpaidResidents.reduce((sum, r) => sum + r.unpaidThisMonth, 0)

  console.log(
    JSON.stringify(
      {
        asOf: today.toISOString().slice(0, 10),
        month: monthLabel,
        totalResidents: results.length,
        unpaidCount: unpaidResidents.length,
        totalOutstanding: Math.round(totalOutstanding * 100) / 100,
        unpaidResidents
      },
      null,
      2
    )
  )
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
