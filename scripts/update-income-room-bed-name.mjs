// One-off: updates roomNum/bedNum/name together on a confirmed income
// record in both deskIncomeEntries and incomingPayments, regenerating the
// incomingPayments title to match (handles both rent and advance/deposit
// title formats).
//
// Usage: node scripts/update-income-room-bed-name.mjs <deskIncomeEntryId> <incomingPaymentId> <newRoomNum> <newBedNum> "<newName>"

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, doc, getDoc, updateDoc } from 'firebase/firestore'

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

const [DESK_ENTRY_ID, INCOMING_PAYMENT_ID, NEW_ROOM, NEW_BED, NEW_NAME] = process.argv.slice(2)
if (!DESK_ENTRY_ID || !INCOMING_PAYMENT_ID || !NEW_ROOM || !NEW_BED || !NEW_NAME) {
  console.error(
    'Usage: node scripts/update-income-room-bed-name.mjs <deskIncomeEntryId> <incomingPaymentId> <newRoomNum> <newBedNum> "<newName>"'
  )
  process.exit(1)
}
const newBedNum = Number(NEW_BED)
function formatBedNum(bedNum) {
  return `Bed ${bedNum}`
}

async function main() {
  const incomingRef = doc(db, 'incomingPayments', INCOMING_PAYMENT_ID)
  const incomingSnap = await getDoc(incomingRef)
  if (!incomingSnap.exists()) {
    console.error('incomingPayments doc not found — aborting before any update.')
    process.exit(1)
  }
  const incoming = incomingSnap.data()

  const isAdvance =
    incoming.paymentType === 'Others' && /Advance|Security Deposit/i.test(incoming.title || '')
  const rentMonthMatch = /Rent month:\s*(\d{4}-\d{2})/.exec(incoming.notes || '')
  const newTitle = isAdvance
    ? `${NEW_NAME} — Room ${NEW_ROOM} / ${formatBedNum(newBedNum)} Advance / Security Deposit`
    : `${NEW_NAME} — Room ${NEW_ROOM} / ${formatBedNum(newBedNum)} Rent (${rentMonthMatch ? rentMonthMatch[1] : ''})`

  console.log(
    `Updating deskIncomeEntries/${DESK_ENTRY_ID}: roomNum -> ${NEW_ROOM}, bedNum -> ${newBedNum}, paidBy -> "${NEW_NAME}"`
  )
  await updateDoc(doc(db, 'deskIncomeEntries', DESK_ENTRY_ID), {
    roomNum: NEW_ROOM,
    bedNum: newBedNum,
    paidBy: NEW_NAME
  })

  console.log(
    `Updating incomingPayments/${INCOMING_PAYMENT_ID}: roomNum -> ${NEW_ROOM}, bedNum -> ${newBedNum}, residentName -> "${NEW_NAME}", title -> "${newTitle}"`
  )
  await updateDoc(incomingRef, {
    roomNum: NEW_ROOM,
    bedNum: newBedNum,
    residentName: NEW_NAME,
    title: newTitle
  })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
