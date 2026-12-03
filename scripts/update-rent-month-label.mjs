// One-off: relabels the rentMonth/notes/title text on a confirmed income
// record in both deskIncomeEntries and incomingPayments. Purely cosmetic —
// rentMonth is never used in balance calculations (see rentCalc.ts).
//
// Usage: node scripts/update-rent-month-label.mjs <deskIncomeEntryId> <incomingPaymentId> <newRentMonth YYYY-MM>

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

const [DESK_ENTRY_ID, INCOMING_PAYMENT_ID, NEW_RENT_MONTH] = process.argv.slice(2)
if (!DESK_ENTRY_ID || !INCOMING_PAYMENT_ID || !NEW_RENT_MONTH) {
  console.error(
    'Usage: node scripts/update-rent-month-label.mjs <deskIncomeEntryId> <incomingPaymentId> <newRentMonth YYYY-MM>'
  )
  process.exit(1)
}

async function main() {
  const deskRef = doc(db, 'deskIncomeEntries', DESK_ENTRY_ID)
  const deskSnap = await getDoc(deskRef)
  if (!deskSnap.exists()) {
    console.error('deskIncomeEntries doc not found — aborting before any update.')
    process.exit(1)
  }
  const desk = deskSnap.data()
  const oldRentMonth = desk.rentMonth || ''
  const newRemarks = (desk.remarks || '').replace(
    new RegExp(oldRentMonth.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&'), 'g'),
    NEW_RENT_MONTH
  )

  const incomingRef = doc(db, 'incomingPayments', INCOMING_PAYMENT_ID)
  const incomingSnap = await getDoc(incomingRef)
  if (!incomingSnap.exists()) {
    console.error('incomingPayments doc not found — aborting before any update.')
    process.exit(1)
  }
  const incoming = incomingSnap.data()
  const newNotes = (incoming.notes || '').replace(oldRentMonth, NEW_RENT_MONTH)
  const newTitle = (incoming.title || '').replace(oldRentMonth, NEW_RENT_MONTH)

  console.log(`Updating deskIncomeEntries/${DESK_ENTRY_ID}: rentMonth -> "${NEW_RENT_MONTH}"`)
  await updateDoc(deskRef, { rentMonth: NEW_RENT_MONTH })

  console.log(
    `Updating incomingPayments/${INCOMING_PAYMENT_ID}: notes -> "${newNotes}", title -> "${newTitle}"`
  )
  await updateDoc(incomingRef, { notes: newNotes, title: newTitle })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
