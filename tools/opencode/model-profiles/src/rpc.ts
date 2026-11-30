import { Rpc } from '@opencode/plugin/rpc';

const meter = {
  type: 'object',
  properties: {
    label: { type: 'string' },
    percent: { type: 'number' },
    resetsAt: { type: 'number' },
    limited: { type: 'boolean' },
  },
  required: ['label', 'percent'],
  additionalProperties: false,
} as const;

/**
 * Server-side quota lookup. Credentials stay in the server process; the TUI
 * only ever receives the normalized meters.
 */
export const ModelProfilesRpc = Rpc.define({
  id: 'model-profiles',
  methods: {
    quota: {
      input: {
        type: 'object',
        properties: { providerID: { type: 'string' }, modelID: { type: 'string' } },
        required: ['providerID'],
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          status: { enum: ['ok', 'unsupported', 'error'] },
          meters: { type: 'array', items: meter },
          message: { type: 'string' },
          hint: { type: 'string' },
        },
        required: ['status'],
        additionalProperties: false,
      },
    },
  },
  events: {},
});
