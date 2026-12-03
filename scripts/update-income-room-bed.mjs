// One-off: fixes roomNum/bedNum on a confirmed income record in both
// deskIncomeEntries and incomingPayments (and regenerates the incomingPayments
// title string), then recalculates the affected resident's balanceAmount
// before and after so the change's effect is visible.
//
// Usage: node scripts/update-income-room-bed.mjs <deskIncomeEntryId> <incomingPaymentId> <newRoomNum> <newBedNum>

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, collection, getDocs, doc, getDoc, updateDoc } from 'firebase/firestore'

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

const [DESK_ENTRY_ID, INCOMING_PAYMENT_ID, NEW_ROOM, NEW_BED] = process.argv.slice(2)
if (!DESK_ENTRY_ID || !INCOMING_PAYMENT_ID || !NEW_ROOM || !NEW_BED) {
  console.error(
    'Usage: node scripts/update-income-room-bed.mjs <deskIncomeEntryId> <incomingPaymentId> <newRoomNum> <newBedNum>'
  )
  process.exit(1)
}
const newBedNum = Number(NEW_BED)

function formatBedNum(bedNum) {
  return `Bed ${bedNum}`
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
function balanceForResident(resident, residents, payments) {
  const occupants = occupantsByRoomBed(residents)
  const totalPaid = payments
    .filter(
      (p) =>
        p.paymentType === 'Hostel Resident Monthly' &&
        paymentBelongsToResident(p, resident, occupants)
    )
    .reduce((sum, p) => sum + (p.amount || 0), 0)
  return calculateResidentBalance(
    resident.rentAmount || 0,
    resident.joiningDate || '',
    totalPaid,
    new Date()
  )
}
// --- end port ---

async function main() {
  const incomingRef = doc(db, 'incomingPayments', INCOMING_PAYMENT_ID)
  const incomingSnap = await getDoc(incomingRef)
  if (!incomingSnap.exists()) {
    console.error('incomingPayments doc not found — aborting before any update.')
    process.exit(1)
  }
  const incoming = incomingSnap.data()

  const residentsSnap = await getDocs(collection(db, 'residents'))
  const residents = residentsSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const paymentsSnap = await getDocs(collection(db, 'incomingPayments'))
  const payments = paymentsSnap.docs.map((d) => ({ id: d.id, ...d.data() }))

  const targetResident = residents.find(
    (r) => r.roomNum === NEW_ROOM && Number(r.bedNum) === newBedNum
  )
  if (targetResident) {
    console.log(
      `Target resident (Room ${NEW_ROOM}/Bed ${NEW_BED}): ${targetResident.name}, balance before: ${targetResident.balanceAmount}`
    )
  } else {
    console.log(`No current resident record found for Room ${NEW_ROOM}/Bed ${NEW_BED}.`)
  }

  const rentMonthMatch = /Rent month:\s*(\d{4}-\d{2})/.exec(incoming.notes || '')
  const rentMonth = rentMonthMatch ? rentMonthMatch[1] : ''
  const newTitle = `${incoming.residentName} — Room ${NEW_ROOM} / ${formatBedNum(newBedNum)} Rent (${rentMonth})`

  console.log(
    `Updating deskIncomeEntries/${DESK_ENTRY_ID}: roomNum -> ${NEW_ROOM}, bedNum -> ${newBedNum}`
  )
  await updateDoc(doc(db, 'deskIncomeEntries', DESK_ENTRY_ID), {
    roomNum: NEW_ROOM,
    bedNum: newBedNum
  })

  console.log(
    `Updating incomingPayments/${INCOMING_PAYMENT_ID}: roomNum -> ${NEW_ROOM}, bedNum -> ${newBedNum}, title -> "${newTitle}"`
  )
  await updateDoc(incomingRef, {
    roomNum: NEW_ROOM,
    bedNum: newBedNum,
    title: newTitle
  })

  if (targetResident) {
    const updatedPayments = payments.map((p) =>
      p.id === INCOMING_PAYMENT_ID ? { ...p, roomNum: NEW_ROOM, bedNum: newBedNum } : p
    )
    const newBalance = balanceForResident(targetResident, residents, updatedPayments)
    console.log(
      `Recalculated balance for ${targetResident.name}: ${targetResident.balanceAmount} -> ${newBalance}`
    )
    if (newBalance !== targetResident.balanceAmount) {
      await updateDoc(doc(db, 'residents', targetResident.id), { balanceAmount: newBalance })
      console.log('Resident balanceAmount updated.')
    } else {
      console.log(
        'Resident balanceAmount unchanged (payment already counted via name-match fallback).'
      )
    }
  }

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
