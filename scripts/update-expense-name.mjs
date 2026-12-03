// One-off: renames the recipient on a confirmed expense record in both
// deskExpenseEntries (paidTo + remarks) and expenses (recipient + notes).
//
// Usage: node scripts/update-expense-name.mjs <deskExpenseEntryId> <expenseId> "<oldName>" "<newName>"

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

const [DESK_ENTRY_ID, EXPENSE_ID, OLD_NAME, NEW_NAME] = process.argv.slice(2)
if (!DESK_ENTRY_ID || !EXPENSE_ID || !OLD_NAME || !NEW_NAME) {
  console.error(
    'Usage: node scripts/update-expense-name.mjs <deskExpenseEntryId> <expenseId> "<oldName>" "<newName>"'
  )
  process.exit(1)
}

function replaceAll(text, oldName, newName) {
  return (text || '').split(oldName).join(newName)
}

async function main() {
  const deskRef = doc(db, 'deskExpenseEntries', DESK_ENTRY_ID)
  const deskSnap = await getDoc(deskRef)
  if (!deskSnap.exists()) {
    console.error('deskExpenseEntries doc not found — aborting before any update.')
    process.exit(1)
  }
  const desk = deskSnap.data()

  const expenseRef = doc(db, 'expenses', EXPENSE_ID)
  const expenseSnap = await getDoc(expenseRef)
  if (!expenseSnap.exists()) {
    console.error('expenses doc not found — aborting before any update.')
    process.exit(1)
  }
  const expense = expenseSnap.data()

  const newRemarks = replaceAll(desk.remarks, OLD_NAME, NEW_NAME)
  const newNotes = replaceAll(expense.notes, OLD_NAME, NEW_NAME)

  console.log(
    `Updating deskExpenseEntries/${DESK_ENTRY_ID}: paidTo -> "${NEW_NAME}", remarks -> "${newRemarks}"`
  )
  await updateDoc(deskRef, { paidTo: NEW_NAME, remarks: newRemarks })

  console.log(`Updating expenses/${EXPENSE_ID}: recipient -> "${NEW_NAME}", notes -> "${newNotes}"`)
  await updateDoc(expenseRef, { recipient: NEW_NAME, notes: newNotes })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
