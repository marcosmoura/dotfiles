import * as realFs from "node:fs";

import { mock } from "bun:test";

type Listener<T> = (value: T) => void;

export class FakeEventEmitter<T> {
  readonly listeners = new Set<Listener<T>>();
  disposed = false;

  // Like vscode's EventEmitter, a disposed emitter ignores new listeners.
  readonly event = (listener: Listener<T>) => {
    if (!this.disposed) {
      this.listeners.add(listener);
    }

    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(value: T): void {
    for (const listener of this.listeners) {
      listener(value);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }
}

export class FakePty {
  readonly dataListeners: Listener<string>[] = [];
  readonly exitListeners: Listener<{ exitCode: number; signal?: number }>[] = [];

  readonly kill = mock(() => {});
  readonly resize = mock((_columns: number, _rows: number) => {});
  readonly write = mock((_data: string) => {});

  onData(listener: Listener<string>) {
    this.dataListeners.push(listener);

    return { dispose: () => {} };
  }

  onExit(listener: Listener<{ exitCode: number; signal?: number }>) {
    this.exitListeners.push(listener);

    return { dispose: () => {} };
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) {
      listener(data);
    }
  }

  emitExit(exitCode: number): void {
    for (const listener of this.exitListeners) {
      listener({ exitCode });
    }
  }
}

export const ptyState: { last?: FakePty; error?: unknown } = {};

export const spawn = mock((_file: string, _args: string[], _options: Record<string, unknown>) => {
  if (ptyState.error !== undefined) {
    throw ptyState.error;
  }

  ptyState.last = new FakePty();

  return ptyState.last;
});

export const fsMock = {
  chmodSync: mock((_path: string, _mode: number) => {}),
  existsSync: mock((_path: string) => true),
};

const closeTerminalEmitter = new FakeEventEmitter<unknown>();

export const vscodeMock = {
  EventEmitter: FakeEventEmitter,
  Uri: {
    file: (fsPath: string) => ({ fsPath, scheme: "file" }),
  },
  ViewColumn: { Active: -1 },
  commands: {
    registerCommand: mock((_command: string, _callback: () => void) => ({ dispose: () => {} })),
  },
  window: {
    activeTextEditor: undefined as { document: { uri: unknown } } | undefined,
    createTerminal: mock((_options: Record<string, unknown>) => ({ show: mock(() => {}) })),
    closeTerminal: (terminal: unknown) => closeTerminalEmitter.fire(terminal),
    onDidCloseTerminal: closeTerminalEmitter.event,
    showErrorMessage: mock(async (_message: string) => undefined),
  },
  workspace: {
    getWorkspaceFolder: mock(
      (_uri: unknown) => undefined as { uri: { fsPath: string } } | undefined,
    ),
    workspaceFolders: undefined as { uri: { fsPath: string } }[] | undefined,
  },
};

const fsCopy = { ...realFs };

mock.module("node:fs", () => ({ ...fsCopy, ...fsMock, default: { ...fsCopy, ...fsMock } }));
mock.module("node-pty", () => ({ spawn }));
mock.module("vscode", () => vscodeMock);

export function resetMocks(): void {
  ptyState.last = undefined;
  ptyState.error = undefined;
  spawn.mockClear();
  fsMock.chmodSync.mockClear();
  fsMock.existsSync.mockClear();
  fsMock.existsSync.mockImplementation(() => true);
  vscodeMock.commands.registerCommand.mockClear();
  vscodeMock.window.activeTextEditor = undefined;
  closeTerminalEmitter.listeners.clear();
  vscodeMock.window.createTerminal.mockClear();
  vscodeMock.window.showErrorMessage.mockClear();
  vscodeMock.workspace.getWorkspaceFolder.mockClear();
  vscodeMock.workspace.getWorkspaceFolder.mockImplementation(() => undefined);
  vscodeMock.workspace.workspaceFolders = undefined;
}
