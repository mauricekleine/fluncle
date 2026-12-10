export function libsqlStorageFailureCode(code: string | undefined, message: string) {
  switch (code) {
    case "SQLITE_IOERR":
    case "SQLITE_FULL":
    case "BLOCKED":
      return code;
    case "SQLITE_UNKNOWN":
      return /write is blocked|no space left/i.test(message) ? code : undefined;
    default:
      return undefined;
  }
}
