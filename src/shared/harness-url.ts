/** Full login links are only for navigation and the explicit copy action. */
export function maskHarnessToken(text: string): string {
  return text.replace(/([?&]token=)[^\s&#]+/gu, '$1••••••••')
}
