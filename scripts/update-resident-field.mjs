// One-off: sets a single numeric field on one resident doc.
//
// Usage: node scripts/update-resident-field.mjs <residentId> <fieldName> <numericValue>

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, doc, getDoc, updateDoc } from 'firebase/firestore'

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

const [RESIDENT_ID, FIELD_NAME, VALUE] = process.argv.slice(2)
if (!RESIDENT_ID || !FIELD_NAME || VALUE === undefined) {
  console.error(
    'Usage: node scripts/update-resident-field.mjs <residentId> <fieldName> <numericValue>'
  )
  process.exit(1)
}

async function main() {
  const ref = doc(db, 'residents', RESIDENT_ID)
  const snap = await getDoc(ref)
  if (!snap.exists()) {
    console.error('Resident doc not found — aborting.')
    process.exit(1)
  }
  const before = snap.data()[FIELD_NAME]
  await updateDoc(ref, { [FIELD_NAME]: Number(VALUE) })
  console.log(`${snap.data().name}: ${FIELD_NAME} ${before} -> ${Number(VALUE)}`)
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
