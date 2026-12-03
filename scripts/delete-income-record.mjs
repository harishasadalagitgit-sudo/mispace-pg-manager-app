// One-off: deletes a confirmed income record from both deskIncomeEntries
// and incomingPayments, then recalculates the resident's balanceAmount so
// it no longer reflects this payment.
//
// Usage: node scripts/delete-income-record.mjs <deskIncomeEntryId> <incomingPaymentId> <roomNum> <bedNum>

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, collection, getDocs, doc, deleteDoc, updateDoc } from 'firebase/firestore'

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

const [DESK_ENTRY_ID, INCOMING_PAYMENT_ID, roomArg, bedArg] = process.argv.slice(2)
if (!DESK_ENTRY_ID || !INCOMING_PAYMENT_ID || !roomArg || !bedArg) {
  console.error(
    'Usage: node scripts/delete-income-record.mjs <deskIncomeEntryId> <incomingPaymentId> <roomNum> <bedNum>'
  )
  process.exit(1)
}

// --- ported from src/renderer/src/lib/rentCalc.ts ---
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
function occupantsByRoomBed(residents) {
  const map = new Map()
  for (const r of residents) {
    const key = `${r.roomNum}-${r.bedNum}`
    if (!map.has(key)) map.set(key, [])
    map.get(key).push({ name: (r.name || '').trim().toLowerCase(), joiningDate: r.joiningDate })
  }
  return map
}
function paymentBelongsToResident(payment, resident, occupants) {
  if (payment.active === false) return false
  if (payment.roomNum === resident.roomNum && payment.bedNum === resident.bedNum) {
    if (resident.joiningDate && payment.paymentDate && payment.paymentDate < resident.joiningDate) {
      return false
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
function monthlyPaymentStatus(rentAmount, joiningDate, totalPaid, today) {
  const result = new Map()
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
function calculateResidentBalance(rentAmount, joiningDate, totalPaid, today) {
  let owed = 0
  for (const { due, amount } of monthlyPaymentStatus(
    rentAmount,
    joiningDate,
    totalPaid,
    today
  ).values()) {
    owed += due - amount
  }
  return Math.round(Math.max(0, owed))
}
// --- end port ---

async function main() {
  const residentsSnap = await getDocs(collection(db, 'residents'))
  const residents = residentsSnap.docs.map((d) => ({ id: d.id, ...d.data() }))

  const resident = residents.find(
    (r) => r.roomNum === roomArg && String(r.bedNum) === String(bedArg)
  )
  if (!resident) {
    console.error(
      `Could not find resident for Room ${roomArg} / Bed ${bedArg} — aborting before any delete.`
    )
    process.exit(1)
  }
  console.log('Resident found:', resident.name, resident.id)

  const paymentsSnap = await getDocs(collection(db, 'incomingPayments'))
  const allPayments = paymentsSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const remainingPayments = allPayments.filter((p) => p.id !== INCOMING_PAYMENT_ID)

  const occupants = occupantsByRoomBed(residents)
  const priorPaidTotal = remainingPayments
    .filter(
      (p) =>
        p.paymentType === 'Hostel Resident Monthly' &&
        paymentBelongsToResident(p, resident, occupants)
    )
    .reduce((sum, p) => sum + (p.amount || 0), 0)

  const newBalance = calculateResidentBalance(
    resident.rentAmount || 0,
    resident.joiningDate || '',
    priorPaidTotal,
    new Date()
  )

  console.log('Deleting deskIncomeEntries/' + DESK_ENTRY_ID)
  await deleteDoc(doc(db, 'deskIncomeEntries', DESK_ENTRY_ID))

  console.log('Deleting incomingPayments/' + INCOMING_PAYMENT_ID)
  await deleteDoc(doc(db, 'incomingPayments', INCOMING_PAYMENT_ID))

  console.log(
    `Updating resident ${resident.id} balanceAmount: ${resident.balanceAmount} -> ${newBalance}`
  )
  await updateDoc(doc(db, 'residents', resident.id), { balanceAmount: newBalance })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
