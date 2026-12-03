// Read-only: replicates Directory.tsx's allResidentRentStatus computation
// for one resident, to debug why "Show Resident Payments" shows a given
// total.
//
// Usage: node scripts/debug-resident-view.mjs <roomNum> <bedNum>

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, collection, getDocs } from 'firebase/firestore'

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

const [roomArg, bedArg] = process.argv.slice(2)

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
const ADVANCE_PAYMENT_GRACE_DAYS = 5
function paymentBelongsToResident(payment, resident, occupants) {
  if (payment.active === false) return { belongs: false, reason: 'inactive' }
  if (payment.roomNum === resident.roomNum && payment.bedNum === resident.bedNum) {
    if (resident.joiningDate && payment.paymentDate && payment.paymentDate < resident.joiningDate) {
      const residentName = (resident.name || '').trim().toLowerCase()
      const paymentName = (payment.residentName || '').trim().toLowerCase()
      const daysBefore =
        (new Date(resident.joiningDate).getTime() - new Date(payment.paymentDate).getTime()) /
        86400000
      const isOwnAdvance = paymentName === residentName && daysBefore <= ADVANCE_PAYMENT_GRACE_DAYS
      if (!isOwnAdvance) {
        return {
          belongs: false,
          reason: `payment dated ${payment.paymentDate} is before joiningDate ${resident.joiningDate} (${daysBefore} days early, name match: ${paymentName === residentName})`
        }
      }
      return {
        belongs: true,
        reason: `advance payment within ${ADVANCE_PAYMENT_GRACE_DAYS}-day grace window`
      }
    }
    return { belongs: true, reason: 'room+bed match' }
  }
  const residentName = (resident.name || '').trim().toLowerCase()
  const paymentName = (payment.residentName || '').trim().toLowerCase()
  if (paymentName !== residentName)
    return { belongs: false, reason: 'room/bed and name both differ' }
  const slotOccupants = occupants.get(`${payment.roomNum}-${payment.bedNum}`) || []
  const coveredByCurrentOccupant = slotOccupants.some(
    (o) => o.joiningDate && payment.paymentDate && payment.paymentDate >= o.joiningDate
  )
  if (coveredByCurrentOccupant)
    return { belongs: false, reason: 'covered by current occupant of that slot' }
  return { belongs: true, reason: 'name-fallback match' }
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
// --- end port ---

async function main() {
  const residentsSnap = await getDocs(collection(db, 'residents'))
  const residents = residentsSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const resident = residents.find(
    (r) => r.roomNum === roomArg && String(r.bedNum) === String(bedArg)
  )
  if (!resident) {
    console.error(`No resident at Room ${roomArg}/Bed ${bedArg}`)
    process.exit(1)
  }
  console.log('Resident:', JSON.stringify(resident, null, 2))

  const paymentsSnap = await getDocs(collection(db, 'incomingPayments'))
  const allPayments = paymentsSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const occupants = occupantsByRoomBed(residents)

  console.log('\n-- Evaluating every incomingPayments doc for this room/bed or name --')
  for (const p of allPayments) {
    const sameSlot = p.roomNum === roomArg && String(p.bedNum) === String(bedArg)
    const sameName =
      (p.residentName || '').trim().toLowerCase() === (resident.name || '').trim().toLowerCase()
    if (!sameSlot && !sameName) continue
    const isRent = p.paymentType === 'Hostel Resident Monthly'
    const verdict = paymentBelongsToResident(p, resident, occupants)
    console.log({
      id: p.id,
      residentName: p.residentName,
      roomNum: p.roomNum,
      bedNum: p.bedNum,
      paymentType: p.paymentType,
      amount: p.amount,
      paymentDate: p.paymentDate,
      countedInFilter: isRent && (p.amount || 0) > 0 && verdict.belongs,
      belongsVerdict: verdict
    })
  }

  const rentPayments = allPayments.filter(
    (p) =>
      p.paymentType === 'Hostel Resident Monthly' &&
      (p.amount || 0) > 0 &&
      paymentBelongsToResident(p, resident, occupants).belongs
  )
  const totalRentPaid = rentPayments.reduce((sum, p) => sum + (p.amount || 0), 0)
  console.log('\ntotalRentPaid (what feeds the payments table):', totalRentPaid)

  const byRentMonth = monthlyPaymentStatus(
    resident.rentAmount || 0,
    resident.joiningDate || '',
    totalRentPaid,
    new Date()
  )
  console.log('\nbyRentMonth breakdown:')
  for (const [k, v] of byRentMonth) console.log(' ', k, v)

  const byPaymentDate = new Map()
  for (const p of rentPayments) {
    const key = (p.paymentDate || '').slice(0, 7)
    if (!key) continue
    byPaymentDate.set(key, (byPaymentDate.get(key) || 0) + (p.amount || 0))
  }
  console.log('\nbyPaymentDate breakdown:', Object.fromEntries(byPaymentDate))
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
