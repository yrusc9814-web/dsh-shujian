/** Explicit product retirement list. Unknown models remain eligible for normal probing. */
export function isRetiredAiModel(modelId: string | null | undefined): boolean {
  return typeof modelId === 'string' && modelId.trim().toLowerCase() === 'step-3.7-flash';
}
