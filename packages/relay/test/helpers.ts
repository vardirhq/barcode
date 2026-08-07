import type { ScanMessage, ServerMessage } from "@barcode/protocol";
import type { Peer } from "../dist/sessions.js";

export class FakePeer implements Peer {
  readonly sent: ServerMessage[] = [];
  closed = false;

  send(message: ServerMessage): void {
    this.sent.push(message);
  }

  close(): void {
    this.closed = true;
  }

  types(): string[] {
    return this.sent.map((m) => m.type);
  }

  last(): ServerMessage | undefined {
    return this.sent[this.sent.length - 1];
  }

  ofType<T extends ServerMessage["type"]>(
    type: T,
  ): Extract<ServerMessage, { type: T }>[] {
    return this.sent.filter((m) => m.type === type) as Extract<
      ServerMessage,
      { type: T }
    >[];
  }

  reset(): void {
    this.sent.length = 0;
  }
}

/** Controllable clock so expiry can be tested without waiting for it. */
export class FakeClock {
  private value: number;

  constructor(start = 1_700_000_000_000) {
    this.value = start;
  }

  now = (): number => this.value;

  advance(ms: number): void {
    this.value += ms;
  }
}

let counter = 0;
export function scan(value: string, format = "CODE_128"): ScanMessage {
  counter += 1;
  return {
    type: "scan",
    id: `scan-${counter}`,
    value,
    format,
    ts: new Date().toISOString(),
  };
}
