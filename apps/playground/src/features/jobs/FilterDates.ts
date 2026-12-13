import type { JobFilters } from "@effect-jobs/playground-contracts/Jobs"

export const earliest = "1970-01-01"
export const latest = "9999-12-30"

const localDay = (millis: number) => {
  const date = new Date(millis)

  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

export const days = (filters: JobFilters) => ({
  from: filters.updatedFrom === undefined ? "" : localDay(filters.updatedFrom),
  through: filters.updatedBefore === undefined ? "" : localDay(filters.updatedBefore - 1)
})

const start = (day: string) => {
  const date = new Date(`${day}T00:00:00`)

  return day >= earliest && day <= latest && localDay(date.getTime()) === day ? date : undefined
}

// Advance the local calendar, not a 24-hour duration: DST days can be shorter
// or longer. The API takes an exclusive upper bound, the UI includes both dates.
export const range = (from: string, through: string) => {
  const first = start(from)
  const last = start(through)

  if ((from && !first) || (through && !last) || (first && last && first > last)) {
    return undefined
  }

  const end = last && new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1)

  return {
    ...(first && { updatedFrom: Math.max(1, first.getTime()) }),
    ...(end && { updatedBefore: end.getTime() })
  }
}
