// Read-only: finds expense records where the RECIPIENT (paidTo/recipient),
// not the staff member who paid, matches a name — optionally within a
// month range.
//
// Usage: node scripts/find-expense-by-recipient.mjs "<name>" [YYYY-MM] [YYYY-MM]

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, collection, getDocs } from 'firebase/firestore'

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

const [nameArg, ...months] = process.argv.slice(2)

function inMonths(dateStr) {
  if (months.length === 0) return true
  if (!dateStr) return false
  return months.includes(dateStr.slice(0, 7))
}

async function main() {
  const deskSnap = await getDocs(collection(db, 'deskExpenseEntries'))
  const desk = deskSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter(
      (e) => (e.paidTo || '').toLowerCase().includes(nameArg.toLowerCase()) && inMonths(e.date)
    )

  const expSnap = await getDocs(collection(db, 'expenses'))
  const exp = expSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter(
      (e) =>
        (e.recipient || '').toLowerCase().includes(nameArg.toLowerCase()) &&
        inMonths(e.dateOfPayment)
    )

  console.log(JSON.stringify({ deskExpenseEntries: desk, expenses: exp }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
