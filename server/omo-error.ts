import { asJsonObject, parseJsonText } from './json'

export function extractOmoErrorMessage(text: string): string {
  let message = text
  let code: number | undefined
  for (;;) {
    const parsed = parseJsonText(message)
    const error = parsed.ok ? asJsonObject(asJsonObject(parsed.value)?.error) : undefined
    if (typeof error?.message !== 'string') break
    message = error.message
    if (typeof error.code === 'number') code = error.code
  }
  return code === undefined ? message : `${code} ${message}`
}
