// Read-only: dumps all employees (id, name, role, status, salary, advanceAmount).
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

async function main() {
  const snap = await getDocs(collection(db, 'employees'))
  const employees = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
  for (const e of employees) {
    console.log(
      `${e.id}  name="${e.name}"  role=${e.role}  status=${e.status}  salary=${e.salary}  advanceAmount=${e.advanceAmount}`
    )
  }
  console.log(`\nTotal: ${employees.length}`)
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
