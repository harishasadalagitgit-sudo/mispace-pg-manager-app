// Read-only: dumps all residents (id, name, room, bed, balanceAmount).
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
  const snap = await getDocs(collection(db, 'residents'))
  const residents = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }))
    .sort((a, b) => Number(a.roomNum) - Number(b.roomNum) || (a.bedNum || 0) - (b.bedNum || 0))
  for (const r of residents) {
    console.log(
      `${r.id}  Room ${r.roomNum}/Bed ${r.bedNum}  ${r.name}  balance=${r.balanceAmount || 0}`
    )
  }
  console.log(`\nTotal: ${residents.length}`)
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('ERROR:', err)
    process.exit(1)
  })
