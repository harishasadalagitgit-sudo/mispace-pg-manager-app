// Read-only lookup: finds expense records matching category, amount, and a
// date (day-of-month) across both deskExpenseEntries (staging) and expenses
// (live website collection).
//
// Usage:
//   node scripts/find-expense-record.mjs "Rice bags" <amount> <MM-DD or YYYY-MM-DD>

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

const [categoryArg, amountArg, dateArg] = process.argv.slice(2)

function matchesDate(dateStr) {
  if (!dateStr) return false
  if (dateArg.length === 10) return dateStr === dateArg
  return dateStr.slice(5) === dateArg
}

async function main() {
  const results = { deskExpenseEntries: [], expenses: [] }

  const deskSnap = await getDocs(collection(db, 'deskExpenseEntries'))
  for (const d of deskSnap.docs) {
    const data = d.data()
    if (
      (data.category || '').toLowerCase() === categoryArg.toLowerCase() &&
      Number(data.amount) === Number(amountArg) &&
      matchesDate(data.date)
    ) {
      results.deskExpenseEntries.push({ id: d.id, ...data })
    }
  }

  const expSnap = await getDocs(collection(db, 'expenses'))
  for (const d of expSnap.docs) {
    const data = d.data()
    const titleMatch = (data.title || '').toLowerCase().includes(categoryArg.toLowerCase())
    const notesMatch = (data.notes || '').toLowerCase().includes(categoryArg.toLowerCase())
    if (
      (titleMatch || notesMatch) &&
      Number(data.amount) === Number(amountArg) &&
      matchesDate(data.dateOfPayment)
    ) {
      results.expenses.push({ id: d.id, ...data })
    }
  }

  console.log(JSON.stringify(results, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
