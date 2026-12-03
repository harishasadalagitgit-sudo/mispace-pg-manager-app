// One-off: renames "Ram" -> "Ramu helper" on the confirmed Oct 1, 2026
// Salary expense record, in both deskExpenseEntries and expenses.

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

async function main() {
  console.log('Updating deskExpenseEntries/jiimmy8psKJiVL8uZHmn')
  await updateDoc(doc(db, 'deskExpenseEntries', 'jiimmy8psKJiVL8uZHmn'), {
    paidTo: 'Ramu helper',
    remarks: 'Ramu helper'
  })

  console.log('Updating expenses/TpkI708OkjBCI5fhDk1e')
  await updateDoc(doc(db, 'expenses', 'TpkI708OkjBCI5fhDk1e'), {
    recipient: 'Ramu helper',
    notes: 'Category: Salary — Ramu helper'
  })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
