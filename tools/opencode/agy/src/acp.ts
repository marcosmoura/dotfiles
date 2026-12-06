// A minimal Agent Client Protocol client: newline-delimited JSON-RPC 2.0 over
// the stdin and stdout of the official `agy acp` server. It carries messages
// only; sign-in, model calls and tools all stay inside `agy`.
import { spawn } from 'node:child_process';

export interface Transport {
  send(line: string): void;
  onLine(listener: (line: string) => void): void;
  /** Called once, when the peer is gone. */
  onClose(listener: (reason: string) => void): void;
  close(): void;
}

export class AcpError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

export interface Handlers {
  notification(method: string, params: unknown): void;
  /** A request from the agent; the resolved value is sent back as its result. */
  request(method: string, params: unknown): Promise<unknown>;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface Incoming {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class Connection {
  #next = 0;
  #pending = new Map<number, Pending>();
  #closed: string | undefined;
  #closeListeners: (() => void)[] = [];

  constructor(
    private readonly transport: Transport,
    private readonly handlers: Handlers,
  ) {
    transport.onLine((line) => this.#receive(line));
    transport.onClose((reason) => {
      this.#closed = reason;
      for (const pending of this.#pending.values()) {
        pending.reject(new Error(reason));
      }
      this.#pending.clear();
      for (const listener of this.#closeListeners) {
        listener();
      }
    });
  }

  onClose(listener: () => void): void {
    this.#closeListeners.push(listener);
  }

  get closed(): boolean {
    return this.#closed !== undefined;
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.#closed !== undefined) {
      return Promise.reject(new Error(this.#closed));
    }
    const id = ++this.#next;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.#send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.#closed === undefined) {
      this.#send({ jsonrpc: '2.0', method, params });
    }
  }

  close(): void {
    this.transport.close();
  }

  #send(message: unknown): void {
    this.transport.send(JSON.stringify(message));
  }

  #receive(line: string): void {
    let message: Incoming;
    try {
      message = JSON.parse(line) as Incoming;
    } catch {
      return;
    }
    if (message.method !== undefined) {
      if (message.id === undefined) {
        // A notification this client cannot read must not take the host down.
        try {
          this.handlers.notification(message.method, message.params);
        } catch (error) {
          console.error(`agy: could not handle ${message.method}:`, error);
        }
        return;
      }
      const { id, method, params } = message;
      const fail = (error: unknown) =>
        this.#send({
          jsonrpc: '2.0',
          id,
          error: {
            code: error instanceof AcpError ? error.code : -32_603,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      // The handler may throw before it returns a promise.
      new Promise((resolve) => resolve(this.handlers.request(method, params))).then(
        (result) => this.#send({ jsonrpc: '2.0', id, result }),
        fail,
      );
      return;
    }
    if (typeof message.id !== 'number') {
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) {
      return;
    }
    this.#pending.delete(message.id);
    if (message.error) {
      pending.reject(new AcpError(message.error.code, message.error.message, message.error.data));
    } else {
      pending.resolve(message.result);
    }
  }
}

const KILL_AFTER = 2000;

/** Starts the ACP server as a child process. Its log goes to agy's own log file. */
export function spawnTransport(
  command: string,
  args: readonly string[],
  killAfter = KILL_AFTER,
): Transport {
  const child = spawn(command, [...args], {
    env: process.env,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdout.setEncoding('utf8');
  // Writing to a server that already exited must not crash the host.
  child.stdin.on('error', () => {});
  return {
    send(line) {
      child.stdin.write(`${line}\n`);
    },
    onLine(listener) {
      let buffer = '';
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk;
        let end = buffer.indexOf('\n');
        while (end !== -1) {
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (line) {
            listener(line);
          }
          end = buffer.indexOf('\n');
        }
      });
    },
    onClose(listener) {
      let closed = false;
      const once = (reason: string) => {
        if (!closed) {
          closed = true;
          listener(reason);
        }
      };
      child.on('error', (error: NodeJS.ErrnoException) =>
        once(
          error.code === 'ENOENT'
            ? `Antigravity CLI not found: could not run "${command}"`
            : `Antigravity CLI failed to start: ${error.message}`,
        ),
      );
      // `close` comes after the last of stdout was read; `exit` can come before.
      child.on('close', (code) => once(`Antigravity CLI exited (code ${code ?? 'none'})`));
    },
    close() {
      child.kill();
      // A server that ignores the request to stop is killed.
      const force = setTimeout(() => child.kill('SIGKILL'), killAfter);
      force.unref();
      child.once('close', () => clearTimeout(force));
    },
  };
}
