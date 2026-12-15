import { pathToFileURL } from 'node:url';
import { buildOperationId, previewAmountMapping, validateOperationId } from '../governed-tools/contract.mjs';
import { usage } from './errors.mjs';

export function ids(entry, args, io) {
  if (args._.length !== Number(entry.path === 'ids check')) throw usage(entry.usage);
  let [operationId] = args._;
  if (entry.path === 'ids build') {
    if (!args.intent || !args.version || args.sequence === undefined) throw usage(entry.usage);
    try {
      operationId = buildOperationId({ intent: args.intent, version: args.version, sequence: Number(args.sequence) });
    } catch (error) {
      if (error.code === 'INVALID_INPUT') error.exit = 2;
      throw error;
    }
  }
  const result = validateOperationId(operationId);
  if (!result.ok) throw Object.assign(usage(result.message), { code: result.code, path: result.path });
  io.data({ ok: true, operationId }, entry.path === 'ids build' ? operationId : `OK  ${operationId}`);
}

export async function previewAmount(entry, args, getClient, io) {
  if (args._.length || !args.tool || args.amount === undefined || !/^[A-Z]{3}$/.test(args.currency ?? '')
      || !['effect', 'record'].includes(args.kind ?? 'effect')) throw usage(entry.usage);
  const input = {
    tool: { name: args.tool, kind: args.kind ?? 'effect', ...(args.system && { system: args.system }) },
    request: { amount_minor: Number(args.amount), currency: args.currency, amount_path: null, signed_amount: !!args.signed },
  };
  if (!args.local) return io.data(await getClient()._request('/api/policies/amount-preview', 'POST', input));

  const module = await import(pathToFileURL(args.local).href);
  const registry = module.default ?? module.bindings ?? module.registry;
  if (!registry) throw usage('Export a default registry or named bindings from the local module.');
  const result = previewAmountMapping(registry, input);
  const rows = result.tools.map(tool => [tool.name, tool.systems.join(','), tool.amount_path?.join('.') ?? 'unmapped',
    tool.amount_source, tool.signed_evidence_available ? 'yes' : 'no'].join('  '));
  io.data(result, ['TOOL  SYSTEMS  AMOUNT PATH  SOURCE  CAN SIGN', ...rows,
    ...result.unmapped_tools.map(name => `No amount mapping in scope for ${name}.`), ...result.notes].join('\n'));
}
