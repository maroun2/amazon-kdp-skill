export type ApiResponse = {
  ok: boolean
  status: number
  headers: Record<string, string | string[] | undefined>
  buffer: Buffer
  json(): any
}
export type RequestOptions = { method?: string; body?: unknown; timeoutMs?: number }
export const API_BASE: string
export const PUBLISH_TIMEOUT_MS: number
export function readApiToken(): string
export function request(pathname: string, options?: RequestOptions): Promise<ApiResponse>
export function api(pathname: string, options?: RequestOptions): Promise<any>
