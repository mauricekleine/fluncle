export function dueWorkIso(value: Date | string, name: string): string {
  const date = typeof value === "string" ? new Date(value) : value;
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`${name} must be a valid timestamp`);
  }
  return date.toISOString();
}

export function dueWorkNowIso(now: Date | string): string {
  const date = typeof now === "string" ? new Date(now) : now;
  if (!Number.isFinite(date.getTime())) {
    throw new RangeError("Due-work evaluation requires a valid now timestamp");
  }
  return date.toISOString();
}
