// The installed `ws` WebSocket client ships no type declarations in this
// repo (@types/ws is not installed, and nothing may be downloaded for tests).
// The Chrome AX harness (agent-dock-entry-ax.test.ts) only uses
// `new WebSocket(url)` plus on('open' | 'message' | 'error'), send and close —
// declare just that surface so the harness stays typechecked like the rest.
// Remove this file if @types/ws is ever added (it would redeclare the module).
declare module 'ws' {
  interface WsClient {
    on(event: 'open' | 'close', listener: () => void): void
    on(event: 'message', listener: (data: unknown) => void): void
    on(event: 'error', listener: (err: Error) => void): void
    send(data: string): void
    close(): void
  }
  const WebSocket: new (url: string) => WsClient
  export default WebSocket
}
