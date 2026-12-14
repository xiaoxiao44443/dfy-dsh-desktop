/** Keep reusable login credentials out of process logs and startup diagnostics. */
export function maskHarnessToken(text: string): string {
  return text.replace(/([?&]token=)[^\s&#]+/gu, '$1••••••••')
}
