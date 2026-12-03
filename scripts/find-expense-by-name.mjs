// Read-only: finds expense records matching recipient/paidBy/paidTo name
// (optionally amount, optionally a date day-of-month), regardless of category.
//
// Usage: node scripts/find-expense-by-name.mjs "<name>" [amount] [MM-DD or YYYY-MM-DD]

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

const [nameArg, amountArg, dateArg] = process.argv.slice(2)

function matchesDate(d) {
  if (!dateArg) return true
  if (!d) return false
  if (dateArg.length === 10) return d === dateArg
  return d.slice(5) === dateArg
}
function matchesAmount(a) {
  if (!amountArg) return true
  return Number(a) === Number(amountArg)
}

async function main() {
  const deskSnap = await getDocs(collection(db, 'deskExpenseEntries'))
  const desk = deskSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter(
      (e) =>
        ((e.paidTo || '').toLowerCase().includes(nameArg.toLowerCase()) ||
          (e.paidBy || '').toLowerCase().includes(nameArg.toLowerCase())) &&
        matchesAmount(e.amount) &&
        matchesDate(e.date)
    )

  const expSnap = await getDocs(collection(db, 'expenses'))
  const exp = expSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter(
      (e) =>
        ((e.recipient || '').toLowerCase().includes(nameArg.toLowerCase()) ||
          (e.paidBy || '').toLowerCase().includes(nameArg.toLowerCase())) &&
        matchesAmount(e.amount) &&
        matchesDate(e.dateOfPayment)
    )

  console.log(JSON.stringify({ deskExpenseEntries: desk, expenses: exp }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
