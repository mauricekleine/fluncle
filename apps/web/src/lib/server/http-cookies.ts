export function readCookie(header: string | null, name: string): string | undefined {
  if (!header) {
    return undefined;
  }

  for (const part of header.split(/;\s*/)) {
    const eq = part.indexOf("=");

    if (eq !== -1 && part.slice(0, eq) === name) {
      return part.slice(eq + 1);
    }
  }

  return undefined;
}
