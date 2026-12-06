// Minimal typings for the parts of unzipper (0.10–0.12) the library importer uses.
declare module 'unzipper' {
  import type { Readable } from 'node:stream'

  export interface ZipFile {
    path: string
    type: 'File' | 'Directory'
    uncompressedSize: number
    buffer(password?: string): Promise<Buffer>
    stream(password?: string): Readable
  }

  export interface CentralDirectory {
    files: ZipFile[]
  }

  export const Open: {
    file(path: string): Promise<CentralDirectory>
    buffer(data: Buffer): Promise<CentralDirectory>
  }
}
