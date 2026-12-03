// Read-only lookup: finds income records matching resident name, room, bed,
// amount, and a date (day-of-month) across both deskIncomeEntries (pending
// desk entries) and incomingPayments (approved live records).
//
// Usage:
//   node scripts/find-income-record.mjs "Arun Sai" <roomNum> <bedNum> <amount> <MM-DD or YYYY-MM-DD>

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

const [nameArg, roomArg, bedArg, amountArg, dateArg] = process.argv.slice(2)

function matchesName(recordName) {
  if (!recordName) return false
  return recordName.toLowerCase().includes(nameArg.toLowerCase())
}

function matchesDate(dateStr) {
  if (!dateStr) return false
  if (dateArg.length === 10) return dateStr === dateArg
  // MM-DD form: match any year
  return dateStr.slice(5) === dateArg
}

async function main() {
  const results = { deskIncomeEntries: [], incomingPayments: [] }

  const deskSnap = await getDocs(collection(db, 'deskIncomeEntries'))
  for (const d of deskSnap.docs) {
    const data = d.data()
    if (
      matchesName(data.paidBy) &&
      String(data.roomNum) === String(roomArg) &&
      String(data.bedNum) === String(bedArg) &&
      Number(data.amount) === Number(amountArg) &&
      matchesDate(data.date)
    ) {
      results.deskIncomeEntries.push({ id: d.id, ...data })
    }
  }

  const paySnap = await getDocs(collection(db, 'incomingPayments'))
  for (const d of paySnap.docs) {
    const data = d.data()
    if (
      matchesName(data.residentName) &&
      String(data.roomNum) === String(roomArg) &&
      String(data.bedNum) === String(bedArg) &&
      Number(data.amount) === Number(amountArg) &&
      matchesDate(data.paymentDate)
    ) {
      results.incomingPayments.push({ id: d.id, ...data })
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
