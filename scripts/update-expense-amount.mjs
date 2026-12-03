// One-off: updates the amount on a confirmed expense record in both
// deskExpenseEntries and expenses.
//
// Usage: node scripts/update-expense-amount.mjs <deskExpenseEntryId> <expenseId> <newAmount>

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, doc, updateDoc } from 'firebase/firestore'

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

const [DESK_ENTRY_ID, EXPENSE_ID, NEW_AMOUNT] = process.argv.slice(2)
if (!DESK_ENTRY_ID || !EXPENSE_ID || NEW_AMOUNT === undefined) {
  console.error(
    'Usage: node scripts/update-expense-amount.mjs <deskExpenseEntryId> <expenseId> <newAmount>'
  )
  process.exit(1)
}

async function main() {
  console.log(`Updating deskExpenseEntries/${DESK_ENTRY_ID}: amount -> ${Number(NEW_AMOUNT)}`)
  await updateDoc(doc(db, 'deskExpenseEntries', DESK_ENTRY_ID), { amount: Number(NEW_AMOUNT) })

  console.log(`Updating expenses/${EXPENSE_ID}: amount -> ${Number(NEW_AMOUNT)}`)
  await updateDoc(doc(db, 'expenses', EXPENSE_ID), { amount: Number(NEW_AMOUNT) })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
