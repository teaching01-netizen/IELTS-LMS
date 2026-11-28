import WsWebSocket from "ws";

/**
 * Node 20 has no global WebSocket; Node 22 and later do. @hocuspocus/provider
 * reads the global when it opens a client, so under the CI runtime (Node 20)
 * every provider test threw "WebSocket is not defined" before it connected.
 * Supply the same implementation the server uses, and leave newer runtimes
 * untouched.
 *
 * A browser WebSocket aborts a close while it is still connecting. ws throws
 * instead ("WebSocket was closed before the connection was established"), and
 * the provider closes retry sockets it has already stopped listening to. Hold
 * the close until the socket settles, and keep an error listener attached so a
 * discarded handshake never surfaces as an unhandled exception.
 */
class BrowserLikeWebSocket extends WsWebSocket {
  private pendingClose: { code?: number | undefined; data?: string | Buffer | undefined } | null = null;

  constructor(address: string | URL, protocols?: string | string[]) {
    super(address, protocols);
    this.on("error", () => undefined);
    this.on("open", () => {
      const pending = this.pendingClose;
      this.pendingClose = null;
      if (pending) super.close(pending.code, pending.data);
    });
    this.on("close", () => {
      this.pendingClose = null;
    });
  }

  override close(code?: number, data?: string | Buffer): void {
    if (this.readyState === WsWebSocket.CONNECTING) {
      this.pendingClose = { code, data };
      return;
    }
    super.close(code, data);
  }
}

if (typeof globalThis.WebSocket === "undefined") {
  globalThis.WebSocket = BrowserLikeWebSocket as unknown as typeof globalThis.WebSocket;
}
