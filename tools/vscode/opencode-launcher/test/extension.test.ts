import { join } from "node:path";

import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { resetMocks, vscodeMock } from "./mocks";

const { activate, deactivate } = await import("../src/extension");
const { OpenCodeTerminal } = await import("../src/terminal/OpenCodeTerminal");

type Context = Parameters<typeof activate>[0];

function setup(): { context: Context; launch: () => void; subscriptions: unknown[] } {
  const subscriptions: unknown[] = [];
  const context = { extensionPath: "/ext", subscriptions } as unknown as Context;

  activate(context);

  const launch = vscodeMock.commands.registerCommand.mock.calls[0][1];

  return { context, launch, subscriptions };
}

function folder(fsPath: string): { uri: { fsPath: string } } {
  return { uri: { fsPath } };
}

describe("activate", () => {
  beforeEach(() => {
    resetMocks();
  });

  test("registers the launch command", () => {
    const { subscriptions } = setup();

    expect(vscodeMock.commands.registerCommand).toHaveBeenCalledTimes(1);
    expect(vscodeMock.commands.registerCommand.mock.calls[0][0]).toBe("opencodeLauncher.launch");
    expect(subscriptions).toHaveLength(3);
  });

  test("shows an error without a workspace folder", () => {
    const { launch, subscriptions } = setup();

    launch();

    expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledWith(
      "OpenCode terminals require an open workspace folder.",
    );
    expect(vscodeMock.window.createTerminal).not.toHaveBeenCalled();
    expect(subscriptions).toHaveLength(3);
  });

  test("shows an error with an empty workspace", () => {
    vscodeMock.workspace.workspaceFolders = [];
    const { launch } = setup();

    launch();

    expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledTimes(1);
    expect(vscodeMock.window.createTerminal).not.toHaveBeenCalled();
  });

  test("uses the first workspace folder without an active editor", () => {
    vscodeMock.workspace.workspaceFolders = [folder("/first"), folder("/second")];
    const { launch } = setup();

    launch();

    expect(vscodeMock.workspace.getWorkspaceFolder).not.toHaveBeenCalled();
    const { pty } = vscodeMock.window.createTerminal.mock.calls[0][0];
    expect((pty as { cwd: string }).cwd).toBe("/first");
  });

  test("prefers the active editor's workspace folder", () => {
    const documentUri = { fsPath: "/second/file.ts" };
    vscodeMock.workspace.workspaceFolders = [folder("/first"), folder("/second")];
    vscodeMock.window.activeTextEditor = { document: { uri: documentUri } };
    vscodeMock.workspace.getWorkspaceFolder.mockImplementation(() => folder("/second"));
    const { launch } = setup();

    launch();

    expect(vscodeMock.workspace.getWorkspaceFolder).toHaveBeenCalledWith(documentUri);
    const { pty } = vscodeMock.window.createTerminal.mock.calls[0][0];
    expect((pty as { cwd: string }).cwd).toBe("/second");
  });

  test("falls back to the first folder when the active file is outside the workspace", () => {
    vscodeMock.workspace.workspaceFolders = [folder("/first")];
    vscodeMock.window.activeTextEditor = { document: { uri: { fsPath: "/tmp/file.ts" } } };
    const { launch } = setup();

    launch();

    const { pty } = vscodeMock.window.createTerminal.mock.calls[0][0];
    expect((pty as { cwd: string }).cwd).toBe("/first");
  });

  test("creates and shows an OpenCode terminal", () => {
    vscodeMock.workspace.workspaceFolders = [folder("/first")];
    const { launch, subscriptions } = setup();

    launch();

    expect(vscodeMock.window.createTerminal).toHaveBeenCalledTimes(1);
    const options = vscodeMock.window.createTerminal.mock.calls[0][0];
    expect(options).toMatchObject({
      iconPath: {
        dark: { fsPath: join("/ext", "assets", "opencode-dark.svg") },
        light: { fsPath: join("/ext", "assets", "opencode-light.svg") },
      },
      location: { viewColumn: vscodeMock.ViewColumn.Active },
      name: "OpenCode",
    });
    expect(options.pty).toBeInstanceOf(OpenCodeTerminal);
    expect(subscriptions).toHaveLength(3);

    const terminal = vscodeMock.window.createTerminal.mock.results[0].value as {
      show: { mock: { calls: unknown[] } };
    };
    expect(terminal.show.mock.calls).toHaveLength(1);
  });

  test("creates a new terminal on every launch", () => {
    vscodeMock.workspace.workspaceFolders = [folder("/first")];
    const { launch } = setup();

    launch();
    launch();

    const calls = vscodeMock.window.createTerminal.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0].pty).not.toBe(calls[1][0].pty);
  });
});

describe("terminal lifecycle", () => {
  beforeEach(() => {
    resetMocks();
    vscodeMock.workspace.workspaceFolders = [folder("/first")];
  });

  function launchTerminal(launch: () => void, index: number) {
    launch();

    return {
      pty: vscodeMock.window.createTerminal.mock.calls[index][0].pty as InstanceType<
        typeof OpenCodeTerminal
      >,
      terminal: vscodeMock.window.createTerminal.mock.results[index].value as unknown,
    };
  }

  test("disposes and forgets a terminal when it closes", () => {
    const { launch, subscriptions } = setup();
    const first = launchTerminal(launch, 0);
    const second = launchTerminal(launch, 1);
    const firstDispose = spyOn(first.pty, "dispose");
    const secondDispose = spyOn(second.pty, "dispose");

    vscodeMock.window.closeTerminal(first.terminal);
    vscodeMock.window.closeTerminal({});

    expect(firstDispose).toHaveBeenCalledTimes(1);
    expect(secondDispose).not.toHaveBeenCalled();
    expect(subscriptions).toHaveLength(3);

    for (const subscription of subscriptions as { dispose: () => void }[]) {
      subscription.dispose();
    }

    expect(firstDispose).toHaveBeenCalledTimes(1);
    expect(secondDispose).toHaveBeenCalledTimes(1);
  });

  test("disposes open terminals when the extension is disposed", () => {
    const { launch, subscriptions } = setup();
    const { pty } = launchTerminal(launch, 0);
    const dispose = spyOn(pty, "dispose");

    for (const subscription of subscriptions as { dispose: () => void }[]) {
      subscription.dispose();
    }

    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe("deactivate", () => {
  test("does not throw", () => {
    expect(() => deactivate()).not.toThrow();
  });
});
