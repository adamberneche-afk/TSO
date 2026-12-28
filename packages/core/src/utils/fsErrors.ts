/** True only for "no such file": the one read failure that means "nothing saved yet". */
export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}
