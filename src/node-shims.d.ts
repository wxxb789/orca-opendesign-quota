declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function writeFile(path: string, data: string, encoding?: 'utf8'): Promise<void>
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:path' {
  export function dirname(path: string): string
  export function join(...parts: string[]): string
}

declare module 'node:http' {
  export interface IncomingMessage {
    url?: string
    method?: string
    headers: Record<string, string | string[] | undefined>
  }
  export interface ServerResponse {
    statusCode: number
    setHeader(name: string, value: string): void
    end(body?: string): void
  }
  export interface AddressInfo {
    port: number
  }
  export interface Server {
    listen(port: number, host: string, callback?: () => void): Server
    close(callback?: (error?: Error) => void): Server
    address(): AddressInfo | string | null
  }
  export function createServer(handler: (request: IncomingMessage, response: ServerResponse) => void): Server
}

declare module 'node:child_process' {
  export interface ChildProcess {
    kill(): boolean
    once(event: 'error', listener: (error: Error) => void): ChildProcess
    once(event: 'close', listener: (code: number | null) => void): ChildProcess
  }
  export function spawn(
    command: string,
    args: readonly string[],
    options?: { stdio?: 'ignore'; windowsHide?: boolean; env?: Record<string, string | undefined> }
  ): ChildProcess
}

declare const process: {
  readonly platform: string
  readonly execPath: string
  readonly env: Record<string, string | undefined>
}
