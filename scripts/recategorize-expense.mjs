// One-off: recategorizes the confirmed Sept 15, 2026 shiva kumar expense
// from Grocery to Salary, in both deskExpenseEntries and expenses.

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
  console.log('Updating deskExpenseEntries/2ZQ0j5lejBIooEJXOzgh: category -> "Salary"')
  await updateDoc(doc(db, 'deskExpenseEntries', '2ZQ0j5lejBIooEJXOzgh'), { category: 'Salary' })

  console.log(
    'Updating expenses/eSApFrAFgTrY424Wo5ye: expenseType -> "Employee Salaries", title -> "Salary", notes -> "Category: Salary"'
  )
  await updateDoc(doc(db, 'expenses', 'eSApFrAFgTrY424Wo5ye'), {
    expenseType: 'Employee Salaries',
    title: 'Salary',
    notes: 'Category: Salary'
  })

  console.log('Done.')
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
