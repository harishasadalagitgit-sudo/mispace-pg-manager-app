// Matches pending income approval requests against the text of an
// admin-uploaded PDF bank statement — a verification aid only. It never
// approves anything itself; it just tells the admin whether a matching
// transaction line was found, so they can approve with more confidence.

export interface BankStatementMatch {
  matched: boolean
  evidenceLine?: string
}

// Splits raw PDF-extracted text into non-empty trimmed lines — bank
// statement PDFs vary wildly in layout, so line-based text search is the
// most reliable cross-bank approach rather than trying to parse columns.
export function splitStatementLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
}

// Every way a whole-rupee amount might be printed in a statement line —
// with/without thousands separators (Indian 1,00,000 grouping or standard
// 100,000 grouping), with/without a trailing ".00".
function amountVariants(amount: number): string[] {
  const whole = Math.round(amount)
  const plain = String(whole)
  const variants = new Set<string>([plain, `${plain}.00`])

  const standardGrouped = plain.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  variants.add(standardGrouped)
  variants.add(`${standardGrouped}.00`)

  if (plain.length > 3) {
    const indianGrouped =
      plain.slice(0, plain.length - 3).replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',' + plain.slice(-3)
    variants.add(indianGrouped)
    variants.add(`${indianGrouped}.00`)
  }

  return Array.from(variants)
}

// Whether a pending entry shows up in the statement text: the exact amount
// must appear on a line, AND that same line must also contain either the
// payer's name or their online transaction reference — amount alone is too
// prone to false positives when multiple residents pay the same rent.
export function matchEntryAgainstStatement(
  entry: { amount: number; paidBy: string; onlineReference?: string },
  lines: string[]
): BankStatementMatch {
  const variants = amountVariants(entry.amount)
  const nameTokens = entry.paidBy
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 3)
  const ref = (entry.onlineReference || '').trim()

  for (const line of lines) {
    if (!variants.some((v) => line.includes(v))) continue
    const lower = line.toLowerCase()
    const hasRef = ref.length >= 4 && line.includes(ref)
    const hasName = nameTokens.some((t) => lower.includes(t))
    if (hasRef || hasName) {
      return { matched: true, evidenceLine: line }
    }
  }
  return { matched: false }
}
