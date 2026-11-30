import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';

import { type FakePty, fsMock, ptyState, resetMocks, spawn } from './mocks';

const { OpenCodeTerminal } = await import('../src/terminal/OpenCodeTerminal');

type Terminal = InstanceType<typeof OpenCodeTerminal>;

function setup(): {
  closes: (void | number)[];
  names: string[];
  terminal: Terminal;
  writes: string[];
} {
  const terminal = new OpenCodeTerminal({ cwd: '/work/project' });
  const closes: (void | number)[] = [];
  const names: string[] = [];
  const writes: string[] = [];

  terminal.onDidClose((code) => closes.push(code));
  terminal.onDidChangeName((name) => names.push(name));
  terminal.onDidWrite((data) => writes.push(data));

  return { closes, names, terminal, writes };
}

function openPty(terminal: Terminal): FakePty {
  terminal.open({ columns: 120, rows: 40 });

  return ptyState.last as FakePty;
}

describe('OpenCodeTerminal', () => {
  const originalTerm = process.env.TERM;

  beforeEach(() => {
    resetMocks();
  });

  afterEach(() => {
    if (originalTerm === undefined) {
      delete process.env.TERM;
    } else {
      process.env.TERM = originalTerm;
    }
  });

  describe('open', () => {
    test('spawns opencode2 in the cwd with the given dimensions', () => {
      const { terminal } = setup();

      terminal.open({ columns: 120, rows: 40 });

      expect(spawn).toHaveBeenCalledTimes(1);
      const [file, args, options] = spawn.mock.calls[0];
      expect(file).toBe('opencode2');
      expect(args).toEqual([]);
      expect(options).toMatchObject({
        cols: 120,
        cwd: '/work/project',
        name: 'xterm-256color',
        rows: 40,
      });
    });

    test('defaults to 80x24 without initial dimensions', () => {
      const { terminal } = setup();

      terminal.open(undefined);

      expect(spawn.mock.calls[0][2]).toMatchObject({ cols: 80, rows: 24 });
    });

    test('defaults TERM to xterm-256color when unset', () => {
      delete process.env.TERM;
      const { terminal } = setup();

      terminal.open(undefined);

      const env = spawn.mock.calls[0][2].env as Record<string, string>;
      expect(env.TERM).toBe('xterm-256color');
    });

    test('keeps an existing TERM and passes the rest of the environment', () => {
      process.env.TERM = 'screen-256color';
      const { terminal } = setup();

      terminal.open(undefined);

      const env = spawn.mock.calls[0][2].env as Record<string, string>;
      expect(env.TERM).toBe('screen-256color');
      expect(env.PATH).toBe(process.env.PATH as string);
    });

    test('makes the node-pty spawn helper executable', () => {
      const { terminal } = setup();

      terminal.open(undefined);

      expect(fsMock.chmodSync).toHaveBeenCalledTimes(1);
      const [helperPath, mode] = fsMock.chmodSync.mock.calls[0];
      expect(helperPath).toEndWith(`prebuilds/${process.platform}-${process.arch}/spawn-helper`);
      expect(mode).toBe(0o755);
    });

    test('skips chmod when the spawn helper is missing', () => {
      fsMock.existsSync.mockImplementation(() => false);
      const { terminal } = setup();

      terminal.open(undefined);

      expect(fsMock.chmodSync).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    test('emits the initial title on open', () => {
      const { names, terminal } = setup();

      terminal.open(undefined);

      expect(names).toEqual(['OpenCode']);
    });

    test('does nothing once disposed', () => {
      const { names, terminal } = setup();

      terminal.dispose();
      terminal.open(undefined);

      expect(spawn).not.toHaveBeenCalled();
      expect(names).toEqual([]);
    });

    test('writes an error and closes with code 1 when spawning fails', () => {
      ptyState.error = new Error('command not found');
      const { closes, terminal, writes } = setup();

      terminal.open(undefined);

      expect(writes).toEqual(['\r\nFailed to start opencode2: command not found\r\n']);
      expect(closes).toEqual([1]);
    });

    test('stringifies non-Error spawn failures', () => {
      ptyState.error = 'boom';
      const { terminal, writes } = setup();

      terminal.open(undefined);

      expect(writes).toEqual(['\r\nFailed to start opencode2: boom\r\n']);
    });

    test('forwards pty output to onDidWrite', () => {
      const { terminal, writes } = setup();
      const pty = openPty(terminal);

      pty.emitData('hello');

      expect(writes).toEqual(['hello']);
    });
  });

  describe('title', () => {
    test.each([
      ['OSC 0 with BEL', '\x1b]0;Session A\x07'],
      ['OSC 2 with BEL', '\x1b]2;Session A\x07'],
      ['OSC 0 with ST', '\x1b]0;Session A\x1b\\'],
      ['OSC 2 with ST', '\x1b]2;Session A\x1b\\'],
      ['surrounded by output', 'before\x1b]0;Session A\x07after'],
      ['padded with spaces', '\x1b]0;  Session A  \x07'],
    ])('extracts the title from %s', (_label, data) => {
      const { names, terminal, writes } = setup();
      const pty = openPty(terminal);

      pty.emitData(data);

      expect(names).toEqual(['OpenCode', 'Session A']);
      expect(writes).toEqual([data]);
    });

    test.each([['OC | Session A'], ['OC|Session A'], ['OC  |  Session A']])(
      'strips the OC prefix from %p',
      (raw) => {
        const { names, terminal } = setup();
        const pty = openPty(terminal);

        pty.emitData(`\x1b]0;${raw}\x07`);

        expect(names).toEqual(['OpenCode', 'Session A']);
      },
    );

    test('ignores other OSC codes', () => {
      const { names, terminal } = setup();
      const pty = openPty(terminal);

      pty.emitData('\x1b]1;Icon name\x07');

      expect(names).toEqual(['OpenCode']);
    });

    test.each([
      ['empty', ''],
      ['whitespace', '   '],
      ['prefix only', 'OC | '],
    ])('ignores a %s title', (_label, raw) => {
      const { names, terminal } = setup();
      const pty = openPty(terminal);

      pty.emitData(`\x1b]0;${raw}\x07`);

      expect(names).toEqual(['OpenCode']);
    });

    test('ignores unchanged titles', () => {
      const { names, terminal } = setup();
      const pty = openPty(terminal);

      pty.emitData('\x1b]0;OC | OpenCode\x07');
      pty.emitData('\x1b]0;Session A\x07');
      pty.emitData('\x1b]2;OC | Session A\x1b\\');
      pty.emitData('\x1b]0;Session B\x07');

      expect(names).toEqual(['OpenCode', 'Session A', 'Session B']);
    });

    test('uses the last title in a chunk', () => {
      const { names, terminal } = setup();
      const pty = openPty(terminal);

      pty.emitData('\x1b]0;Session A\x07out\x1b]2;Session B\x1b\\more\x1b]0;Session C\x07');

      expect(names).toEqual(['OpenCode', 'Session C']);
    });

    test.each([
      ['inside the introducer', ['out\x1b', ']0;Session A\x07']],
      ['after the introducer', ['out\x1b]2;', 'Session A\x07']],
      ['inside the title', ['\x1b]0;Sess', 'ion A\x07']],
      ['inside the ST terminator', ['\x1b]0;Session A\x1b', '\\']],
      ['across three chunks', ['\x1b]0;Se', 'ssi', 'on A\x07']],
    ])('extracts a title split %s', (_label, chunks) => {
      const { names, terminal, writes } = setup();
      const pty = openPty(terminal);

      for (const chunk of chunks) {
        pty.emitData(chunk);
      }

      expect(names).toEqual(['OpenCode', 'Session A']);
      expect(writes).toEqual(chunks);
    });

    test('does not reuse a completed title from a previous chunk', () => {
      const { names, terminal } = setup();
      const pty = openPty(terminal);

      const buffer = () => (terminal as unknown as { titleBuffer: string }).titleBuffer;

      pty.emitData('\x1b]0;Session A\x07');
      expect(buffer()).toBe('');
      pty.emitData('\x1b]0;Sess');
      expect(buffer()).toBe('\x1b]0;Sess');
      pty.emitData('ion B\x07');
      expect(buffer()).toBe('');
      pty.emitData('plain output');

      expect(names).toEqual(['OpenCode', 'Session A', 'Session B']);
    });

    test('drops an unterminated title that grows past the buffer cap', () => {
      const { names, terminal } = setup();
      const pty = openPty(terminal);

      pty.emitData('\x1b]0;');
      pty.emitData('x'.repeat(5000));
      pty.emitData('\x07');

      expect(names).toEqual(['OpenCode']);
    });

    test('emits no title before open', () => {
      const { names } = setup();

      expect(names).toEqual([]);
    });
  });

  describe('input and resize', () => {
    test('forwards input to the pty', () => {
      const { terminal } = setup();
      const pty = openPty(terminal);

      terminal.handleInput('ls\r');

      expect(pty.write).toHaveBeenCalledWith('ls\r');
    });

    test('forwards dimensions to the pty', () => {
      const { terminal } = setup();
      const pty = openPty(terminal);

      terminal.setDimensions({ columns: 100, rows: 30 });

      expect(pty.resize).toHaveBeenCalledWith(100, 30);
    });

    test('ignores input and resize before open', () => {
      const { terminal } = setup();

      expect(() => {
        terminal.handleInput('x');
        terminal.setDimensions({ columns: 1, rows: 1 });
      }).not.toThrow();
    });

    test('ignores input and resize after close', () => {
      const { terminal } = setup();
      const pty = openPty(terminal);

      terminal.close();
      terminal.handleInput('x');
      terminal.setDimensions({ columns: 1, rows: 1 });

      expect(pty.write).not.toHaveBeenCalled();
      expect(pty.resize).not.toHaveBeenCalled();
    });
  });

  describe('close and dispose', () => {
    test.each([['close'], ['dispose']] as const)('%s kills the pty once', (method) => {
      const { closes, terminal } = setup();
      const pty = openPty(terminal);

      terminal[method]();
      terminal[method]();
      terminal.close();
      terminal.dispose();

      expect(pty.kill).toHaveBeenCalledTimes(1);
      expect(closes).toEqual([]);
    });

    test('close before open does not throw', () => {
      const { terminal } = setup();

      expect(() => terminal.close()).not.toThrow();
    });

    test('pty exit fires onDidClose with the exit code', () => {
      const { closes, terminal } = setup();
      const pty = openPty(terminal);

      pty.emitExit(3);

      expect(closes).toEqual([3]);
      expect(pty.kill).not.toHaveBeenCalled();
    });

    test('pty exit with code 0 fires onDidClose', () => {
      const { closes, terminal } = setup();
      const pty = openPty(terminal);

      pty.emitExit(0);

      expect(closes).toEqual([0]);
    });

    test('does not kill the pty after it exited', () => {
      const { terminal } = setup();
      const pty = openPty(terminal);

      pty.emitExit(0);
      terminal.dispose();

      expect(pty.kill).not.toHaveBeenCalled();
    });

    test('fires no events after dispose', () => {
      const { closes, names, terminal, writes } = setup();
      const pty = openPty(terminal);

      terminal.dispose();
      pty.emitData('\x1b]0;Session A\x07late output');
      pty.emitExit(2);

      expect(names).toEqual(['OpenCode']);
      expect(writes).toEqual([]);
      expect(closes).toEqual([]);
    });

    test('listeners added after dispose are never called', () => {
      const { terminal } = setup();
      const pty = openPty(terminal);
      const listener = mock(() => {});

      terminal.dispose();
      terminal.onDidWrite(listener);
      pty.emitData('late');

      expect(listener).not.toHaveBeenCalled();
    });
  });
});
