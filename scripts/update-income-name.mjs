// One-off: renames the resident name on a confirmed income record in both
// deskIncomeEntries (paidBy) and incomingPayments (residentName + title).
//
// Usage: node scripts/update-income-name.mjs <deskIncomeEntryId> <incomingPaymentId> "<newName>"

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

const [DESK_ENTRY_ID, INCOMING_PAYMENT_ID, NEW_NAME] = process.argv.slice(2)
if (!DESK_ENTRY_ID || !INCOMING_PAYMENT_ID || !NEW_NAME) {
  console.error(
    'Usage: node scripts/update-income-name.mjs <deskIncomeEntryId> <incomingPaymentId> "<newName>"'
  )
  process.exit(1)
}

async function main() {
  const incomingRef = doc(db, 'incomingPayments', INCOMING_PAYMENT_ID)
  const incomingSnap = await getDoc(incomingRef)
  if (!incomingSnap.exists()) {
    console.error('incomingPayments doc not found — aborting before any update.')
    process.exit(1)
  }
  const incoming = incomingSnap.data()
  const oldName = incoming.residentName || ''
  const newTitle = (incoming.title || '').replace(oldName, NEW_NAME)

  console.log(`Updating deskIncomeEntries/${DESK_ENTRY_ID}: paidBy -> "${NEW_NAME}"`)
  await updateDoc(doc(db, 'deskIncomeEntries', DESK_ENTRY_ID), { paidBy: NEW_NAME })

  console.log(
    `Updating incomingPayments/${INCOMING_PAYMENT_ID}: residentName -> "${NEW_NAME}", title -> "${newTitle}"`
  )
  await updateDoc(incomingRef, { residentName: NEW_NAME, title: newTitle })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
