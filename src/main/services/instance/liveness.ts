/**
 * Unified child-process liveness check (0.2.7 WP4).
 *
 * A child is alive only while it has neither an exit code nor a terminating
 * signal. POSIX/Windows children killed by a signal report `exitCode === null`
 * with `signalCode` set, so checking `exitCode` alone treats a dead process as
 * alive forever. Nullish checks keep lightweight test mocks that omit one of
 * the properties working.
 */
export interface ChildLivenessLike {
  exitCode?: number | null
  signalCode?: NodeJS.Signals | string | null
}

export function isChildAlive(child: ChildLivenessLike | null | undefined): boolean {
  if (!child) return false
  return child.exitCode == null && child.signalCode == null
}
