// One-off: renames "bhim sweeper"/"Bhim sweeper" to "Bheem Prabhas" on the
// two confirmed expense records (Sept 16 and Sept 21, 2026), in both
// deskExpenseEntries and expenses.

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
  console.log('Updating Sept 21 record (JDPr3bQCvbljJQRbJI3j / LVLN4d3NyfCBJyf2tz1Z)')
  await updateDoc(doc(db, 'deskExpenseEntries', 'JDPr3bQCvbljJQRbJI3j'), {
    paidTo: 'Bheem Prabhas',
    remarks: 'Bheem Prabhas'
  })
  await updateDoc(doc(db, 'expenses', 'LVLN4d3NyfCBJyf2tz1Z'), {
    recipient: 'Bheem Prabhas',
    notes: 'Category: Grocery — Bheem Prabhas'
  })

  console.log('Updating Sept 16 record (bUyIUcNlJnVtgJT59fjX / bEiWukE7VSD57sLmev62)')
  await updateDoc(doc(db, 'deskExpenseEntries', 'bUyIUcNlJnVtgJT59fjX'), {
    paidTo: 'Bheem Prabhas'
  })
  await updateDoc(doc(db, 'expenses', 'bEiWukE7VSD57sLmev62'), {
    recipient: 'Bheem Prabhas'
  })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
