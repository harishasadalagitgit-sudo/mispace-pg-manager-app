// One-off: deletes a confirmed expense record from both deskExpenseEntries
// and expenses.
//
// Usage: node scripts/delete-expense-record.mjs <deskExpenseEntryId> <expenseId>

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, doc, deleteDoc } from 'firebase/firestore'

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

const [DESK_ENTRY_ID, EXPENSE_ID] = process.argv.slice(2)
if (!DESK_ENTRY_ID || !EXPENSE_ID) {
  console.error('Usage: node scripts/delete-expense-record.mjs <deskExpenseEntryId> <expenseId>')
  process.exit(1)
}

async function main() {
  console.log('Deleting deskExpenseEntries/' + DESK_ENTRY_ID)
  await deleteDoc(doc(db, 'deskExpenseEntries', DESK_ENTRY_ID))

  console.log('Deleting expenses/' + EXPENSE_ID)
  await deleteDoc(doc(db, 'expenses', EXPENSE_ID))

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
