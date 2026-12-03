// Read-only: replicates Directory.tsx's advancePaidByEmployee computation
// for a given month, to debug why the Employees tab column might show
// nothing.
//
// Usage: node scripts/debug-employee-advance.mjs <YYYY-MM>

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

const month = process.argv[2]
if (!month) {
  console.error('Usage: node scripts/debug-employee-advance.mjs <YYYY-MM>')
  process.exit(1)
}

async function main() {
  const empSnap = await getDocs(collection(db, 'employees'))
  const employees = empSnap.docs.map((d) => ({ id: d.id, ...d.data() }))

  const expSnap = await getDocs(collection(db, 'expenses'))
  const expenses = expSnap.docs.map((d) => ({ id: d.id, ...d.data() }))

  const salaryExpensesThisMonth = expenses.filter(
    (e) => e.expenseType === 'Employee Salaries' && (e.dateOfPayment || '').startsWith(month)
  )
  console.log(`Salary-category expenses in ${month}: ${salaryExpensesThisMonth.length}`)
  for (const e of salaryExpensesThisMonth) {
    console.log(`  ${e.dateOfPayment}  recipient="${e.recipient}"  amount=${e.amount}`)
  }

  console.log('\nPer-employee match:')
  for (const emp of employees) {
    const name = (emp.name || '').trim().toLowerCase()
    const matches = salaryExpensesThisMonth.filter(
      (exp) => (exp.recipient || '').trim().toLowerCase() === name
    )
    const total = matches.reduce((sum, exp) => sum + (exp.amount || 0), 0)
    console.log(`  "${emp.name}" -> ${matches.length} match(es), total ₹${total}`)
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
