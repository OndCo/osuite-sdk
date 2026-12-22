import { readFileSync } from 'node:fs';

const example = name => JSON.parse(readFileSync(new URL('./fixtures/custom-target/example1.' + name + '.json', import.meta.url)));
export const spec = example('spec');
export const sample = {
  body: { ...example('committed.sample').http.body, fee_minor: 77 },
  facts: {
    id: 'pay_17', operationId: 'op_17',
    actionId: 'act_55627090f28abd4505a081c96a9a441eafbe381309aeb84b9507f04fdadf548a',
    inputDigest: 'd672f15a154200a0ea65a79f05075a5fa34c7deb0604a94bba65697af8fe620c',
    tenant: 'north', environment: 'live', subject: 'beneficiary_42', amount: 1250, currency: 'USD', status: 'posted',
  },
  statuses: { posted: 'final_success', received: 'in_progress', processing: 'in_progress',
    declined_final: 'final_failure', disputed: 'reversed' },
};
