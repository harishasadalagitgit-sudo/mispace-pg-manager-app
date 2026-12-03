// One-off: sets preOctoberOutstandingBalance = 0 for every resident, then
// applies the specific non-zero overrides given by the admin.
//
// Usage: node scripts/set-pre-october-balances.mjs

import { readFileSync } from 'node:fs'
import { initializeApp } from 'firebase/app'
import { getFirestore, collection, getDocs, doc, updateDoc } from 'firebase/firestore'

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

// id -> preOctoberOutstandingBalance, confirmed against the live resident list.
const OVERRIDES = {
  '30sb3kCtWt9rqx2RkdBR': 3000, // Room 104 / Bed 1 - SelvaRaj
  R8ZpPyk3491fJEp6fstP: 6000, // Room 202 / Bed 1 - Sanjaya Sandeep Kumar
  Xhz612FS4y9LQw21Whq4: 4000, // Room 204 / Bed 2 - Yarroja Pavan
  lc2zgsUHGxCusOL5YDYl: 3500, // Room 204 / Bed 1 - M D Zaid
  PsxhmlRhom2O1VdkvKxX: 1500, // Room 207 / Bed 5 - Hari Krishna
  uiivZcw1IKNIzhnR2KxB: 6000, // Room 307 / Bed 3 - Kandavalli Sai Durga Swamy
  D8Qkv1B8wKtHQbCh9G3t: 1000, // Room 407 / Bed 3 - Aleem 407r1
  aB6aeO0r5NaIWwzf5pPB: 1500 // Room 508 / Bed 2 - Aditya Narayana
}

async function main() {
  const snap = await getDocs(collection(db, 'residents'))
  const residents = snap.docs.map((d) => ({ id: d.id, ...d.data() }))

  let count = 0
  for (const r of residents) {
    const value = OVERRIDES[r.id] ?? 0
    await updateDoc(doc(db, 'residents', r.id), { preOctoberOutstandingBalance: value })
    count++
    if (value !== 0) {
      console.log(
        `${r.name} (Room ${r.roomNum}/Bed ${r.bedNum}): preOctoberOutstandingBalance = ${value}`
      )
    }
  }
  console.log(
    `\nSet preOctoberOutstandingBalance on ${count} residents (${Object.keys(OVERRIDES).length} non-zero).`
  )
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
