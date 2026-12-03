// Read-only: dumps a resident's record plus every incomingPayments doc
// matching their name (case-insensitive), for debugging balance discrepancies.
//
// Usage: node scripts/find-resident-payments.mjs "<name>"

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

const nameArg = process.argv[2]
if (!nameArg) {
  console.error('Usage: node scripts/find-resident-payments.mjs "<name>"')
  process.exit(1)
}

async function main() {
  const residentsSnap = await getDocs(collection(db, 'residents'))
  const residents = residentsSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((r) => (r.name || '').toLowerCase().includes(nameArg.toLowerCase()))

  const paymentsSnap = await getDocs(collection(db, 'incomingPayments'))
  const payments = paymentsSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((p) => (p.residentName || '').toLowerCase().includes(nameArg.toLowerCase()))

  const deskSnap = await getDocs(collection(db, 'deskIncomeEntries'))
  const deskEntries = deskSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((p) => (p.paidBy || '').toLowerCase().includes(nameArg.toLowerCase()))

  console.log(JSON.stringify({ residents, payments, deskEntries }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
