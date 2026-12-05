// The Node built-ins the worker uses. The repo ships no @types/node (the worker runs on Orca's own
// Node), so only what worker.ts calls is declared.
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { env?: Record<string, string | undefined>; timeout?: number; shell?: boolean },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): void
}

declare module 'node:path' {
  export const delimiter: string
  export function dirname(file: string): string
}

declare const process: {
  platform: string
  execPath: string
  env: Record<string, string | undefined>
}
