import { z } from "zod";

/** A held terminal asks for a fresh lease this long before its current one ends. */
export const leaseRenewAheadMs = 45_000;
/** A renewal that cannot be read is retried this often until the lease ends. */
export const leaseRenewRetryMs = 15_000;
/** The close reason when the holder names no cause; the client reconnects. */
export const terminalAuthorityEnded = "terminal authority ended";

/**
 * Open terminal relays on this Computer. A terminal socket carries no
 * authority of its own: it lives only while the decision that admitted it
 * still allows `computer.execute`. A newer non-allowed decision closes it when
 * delivered, and the decision's lease closes it at `expiresAt` unless a renewed
 * decision has arrived by then. A holder with nobody else to renew its decision
 * (an SSH session, an Oyster terminal) asks for one shortly before the end; a refusal ends the
 * socket at once, and an answer that cannot be read is retried until the lease
 * ends it. A holder may also watch an authority of its own (an SSH session's
 * login) and end the socket when that lapses. The client reconnects with a
 * fresh ticket.
 */
type HeldTerminal = {
  readonly recheck: () => void;
  readonly expiresAt: () => number | null;
  readonly close: () => void;
  readonly renew: TerminalAuthority["renew"];
  readonly endedReason: TerminalAuthority["endedReason"];
  renewing: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  unwatch: () => void;
};

/** The authority one held socket lives under. */
export type TerminalAuthority = Readonly<{
  recheck: () => void;
  expiresAt: () => number | null;
  /**
   * Ask for a fresh decision; its delivery moves `expiresAt`. "refused" means
   * access ended; a rejection means it could not be read.
   */
  renew?: () => Promise<"delivered" | "refused">;
  /** The plain cause shown to the person, once one is known (123 bytes at most). */
  endedReason?: () => string | undefined;
  /**
   * Start watching an authority this fence cannot read synchronously; call
   * `end` to close the socket. Returns the stop, run once the socket ends.
   */
  watch?: (end: () => void) => () => void;
}>;

/** Workers deliver text as string and, with arraybuffer binaryType, bytes as ArrayBuffer. */
const terminalFrame = z.union([z.string(), z.instanceof(ArrayBuffer)]);

/** WebSocket close() accepts 1000 and the 3000-4999 registered/private ranges. */
function forwardableCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
}

type TerminalLease =
  | Readonly<{ kind: "allowed"; expiresAt: number }>
  | Readonly<{ kind: "ended"; cause: unknown }>;

/** Any refusal, including an unexpected one, ends the terminal (fail closed). */
function currentLease(held: HeldTerminal): TerminalLease {
  try {
    held.recheck();
  } catch (cause) {
    return { kind: "ended", cause };
  }
  const expiresAt = held.expiresAt();
  return expiresAt === null
    ? { kind: "ended", cause: null }
    : { kind: "allowed", expiresAt };
}

export class ComputerTerminalFence {
  readonly #open = new Set<HeldTerminal>();
  readonly #renewalFailed: (cause: unknown) => void;

  /** `renewalFailed` records an unreadable renewal; the lease still applies. */
  constructor(renewalFailed: (cause: unknown) => void) {
    this.#renewalFailed = renewalFailed;
  }

  /**
   * Relay an accepted terminal upgrade through this Computer so authority can
   * end it. Any other response passes through unchanged.
   */
  hold(response: Response, authority: TerminalAuthority): Response {
    const upstream = response.webSocket;
    if (response.status !== 101 || upstream === null) return response;
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    upstream.binaryType = "arraybuffer";
    server.binaryType = "arraybuffer";
    upstream.accept();
    server.accept();
    const held: HeldTerminal = {
      recheck: authority.recheck,
      expiresAt: authority.expiresAt,
      renew: authority.renew,
      endedReason: authority.endedReason,
      renewing: false,
      timer: undefined,
      unwatch: () => undefined,
      close: () => {
        this.#release(held);
        server.close(4403, held.endedReason?.() ?? terminalAuthorityEnded);
        upstream.close(1000, terminalAuthorityEnded);
      },
    };
    const end = (peer: WebSocket, code: number, reason: string) => {
      this.#release(held);
      if (peer.readyState === WebSocket.OPEN)
        peer.close(forwardableCode(code), reason);
    };
    upstream.addEventListener("message", (event) => {
      server.send(terminalFrame.parse(event.data));
    });
    server.addEventListener("message", (event) => {
      upstream.send(terminalFrame.parse(event.data));
    });
    upstream.addEventListener("close", (event) => {
      end(server, event.code, event.reason);
    });
    server.addEventListener("close", (event) => {
      end(upstream, event.code, event.reason);
    });
    upstream.addEventListener("error", () => {
      end(server, 1011, "terminal relay failed");
    });
    server.addEventListener("error", () => {
      end(upstream, 1011, "terminal relay failed");
    });
    this.#open.add(held);
    if (authority.watch !== undefined)
      held.unwatch = authority.watch(() => {
        if (this.#open.has(held)) held.close();
      });
    this.#enforce(held);
    return new Response(null, {
      status: 101,
      headers: response.headers,
      webSocket: client,
    });
  }

  /** Re-evaluate every open terminal after authority changed on this Computer. */
  recheck(): void {
    for (const held of this.#open) this.#enforce(held);
  }

  #enforce(held: HeldTerminal): void {
    if (!this.#open.has(held)) return;
    clearTimeout(held.timer);
    held.timer = undefined;
    const lease = currentLease(held);
    if (lease.kind === "ended") {
      held.close();
      return;
    }
    const left = lease.expiresAt - Date.now();
    let next = left;
    if (held.renew !== undefined) {
      if (left > leaseRenewAheadMs) next = left - leaseRenewAheadMs;
      else {
        this.#renew(held, held.renew);
        next = Math.min(left, leaseRenewRetryMs);
      }
    }
    held.timer = setTimeout(
      () => {
        this.#enforce(held);
      },
      Math.max(0, next),
    );
  }

  /** One ask at a time; the delivered decision re-arms the timer by itself. */
  #renew(
    held: HeldTerminal,
    renew: NonNullable<TerminalAuthority["renew"]>,
  ): void {
    if (held.renewing) return;
    held.renewing = true;
    renew().then(
      (answer) => {
        held.renewing = false;
        if (answer === "refused" && this.#open.has(held)) held.close();
      },
      (cause: unknown) => {
        held.renewing = false;
        this.#renewalFailed(cause);
      },
    );
  }

  #release(held: HeldTerminal): void {
    clearTimeout(held.timer);
    held.timer = undefined;
    if (this.#open.delete(held)) held.unwatch();
  }
}
