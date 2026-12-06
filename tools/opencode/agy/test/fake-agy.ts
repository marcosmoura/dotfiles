#!/usr/bin/env bun
// A stand-in for the `agy` binary, for tests that start a real process. It
// answers `models` and speaks just enough ACP for one echoing session.
// FAKE_AGY_MODE=stubborn makes it ignore prompts, cancels and SIGTERM.
import { createInterface } from 'node:readline';

const stubborn = process.env.FAKE_AGY_MODE === 'stubborn';
const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);

if (process.argv[2] === 'models') {
  console.log('Fetching available models...');
  console.log('gemini-4-neon-low\tGemini 4 Neon (Low)');
  console.log('gemini-4-neon-high\tGemini 4 Neon (High)');
} else if (process.argv[2] === 'acp') {
  if (stubborn) {
    process.on('SIGTERM', () => {});
  }
  const options = [
    { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
    { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
    { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] },
  ];
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line) as {
      id?: number;
      method?: string;
      params: { configId?: string; value?: string; prompt?: { text?: string }[] };
    };
    const reply = (result: object) => send({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      reply({ protocolVersion: 1 });
    } else if (method === 'session/new') {
      reply({ sessionId: 'fake-session', configOptions: options });
    } else if (method === 'session/set_config_option') {
      const option = options.find((candidate) => candidate.id === params.configId);
      if (option && params.value) {
        option.currentValue = params.value;
      }
      reply({ configOptions: options });
    } else if (method === 'session/prompt' && !stubborn) {
      const text = (params.prompt ?? []).map((block) => block.text).join(' + ');
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'fake-session',
          // A multi-byte character, to exercise how lines are put together.
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `é ${text}` },
          },
        },
      });
      reply({ stopReason: 'end_turn' });
    }
  }
}
