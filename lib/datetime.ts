// Date and time-zone helpers with no server-only dependencies, so the browser can use them too.

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone })
    return true
  } catch {
    return false
  }
}

export function currentDateTime(timeZone: string, now: Date): Record<string, string | number> {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  )
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : String(parts.timeZoneName).replace('GMT', '')
  return {
    timezone: timeZone,
    local_iso: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`,
    local: new Intl.DateTimeFormat('en-GB', { timeZone, dateStyle: 'full', timeStyle: 'long' }).format(now),
    day_of_week: new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long' }).format(now),
    utc_offset: offset,
    utc_iso: now.toISOString(),
    unix_seconds: Math.floor(now.getTime() / 1000),
  }
}

/**
 * The line put before a user message in the model's input so it knows when the message was sent, e.g.
 * `[Sent Monday 2026-11-30T14:05:09+00:00 (Europe/London)]`. Null when `sentAt` is missing or unreadable.
 */
export function sentTimestamp(sentAt: string | undefined, timeZone: string | undefined): string | null {
  const date = sentAt ? new Date(sentAt) : null
  if (!date || Number.isNaN(date.getTime())) return null
  const zone = timeZone && isValidTimeZone(timeZone) ? timeZone : 'UTC'
  const { day_of_week, local_iso } = currentDateTime(zone, date)
  return `[Sent ${day_of_week} ${local_iso} (${zone})]`
}
