// Sentinel bed number for income tied to a room/booking that hasn't been
// assigned an actual bed yet (e.g. a booking advance) — kept as -1 rather
// than null/undefined so DeskIncomeEntry.bedNum can stay a plain `number`.
export const NOT_ASSIGNED_BED = -1

// Sentinel bed number for a stopgap placement — a resident squeezed into a
// room as overflow (e.g. it was full at move-in/move time) rather than
// given a settled bed. Lets a resident or income entry go into that room
// even when every real bed is taken, and doesn't count against the room's
// normal capacity. Distinct from NOT_ASSIGNED_BED, which means no bed at
// all rather than a real-but-temporary one.
export const TEMPORARY_BED = -2

export function formatBedNum(bedNum: number | null | undefined): string {
  if (bedNum === NOT_ASSIGNED_BED) return 'Not assigned yet'
  if (bedNum === TEMPORARY_BED) return 'Temporary bed'
  if (bedNum === null || bedNum === undefined) return '—'
  return `Bed ${bedNum}`
}
