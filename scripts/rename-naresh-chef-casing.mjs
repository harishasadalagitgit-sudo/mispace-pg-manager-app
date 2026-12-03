// One-off: fixes casing "naresh chef" -> "Naresh chef" on the confirmed
// Oct 2, 2026 Salary expense record, in both deskExpenseEntries and expenses.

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
  console.log('Updating deskExpenseEntries/2L37gMsDV7T6VBYu0O9J')
  await updateDoc(doc(db, 'deskExpenseEntries', '2L37gMsDV7T6VBYu0O9J'), {
    paidTo: 'Naresh chef',
    remarks: 'Naresh chef salary'
  })

  console.log('Updating expenses/tkAuM664rsDl6TyvDfBe')
  await updateDoc(doc(db, 'expenses', 'tkAuM664rsDl6TyvDfBe'), {
    recipient: 'Naresh chef',
    notes: 'Category: Salary — Naresh chef salary'
  })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
