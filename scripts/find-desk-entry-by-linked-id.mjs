// Read-only: finds the deskIncomeEntries doc whose linkedIncomingPaymentId
// matches a given incomingPayments doc id.
//
// Usage: node scripts/find-desk-entry-by-linked-id.mjs <incomingPaymentId>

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

const target = process.argv[2]

async function main() {
  const snap = await getDocs(collection(db, 'deskIncomeEntries'))
  const match = snap.docs.find((d) => d.data().linkedIncomingPaymentId === target)
  if (!match) {
    console.log('No deskIncomeEntries doc found with that linkedIncomingPaymentId.')
    return
  }
  console.log(JSON.stringify({ id: match.id, ...match.data() }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
