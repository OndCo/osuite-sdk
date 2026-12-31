import { expect, it } from 'vitest';
import { inventoryItems } from '../../sdk/cli/inventory.mjs';

it('checks every column including blank or repeated columns before upload', () => {
  for (const text of ['external_id,kind,secret\nx,api_token,', '[{"external_id":"x","kind":"api_token","secret":"private"}]']) {
    expect(() => inventoryItems(text)).toThrow(/secret.*public_key_fingerprint/);
    expect(() => inventoryItems(text)).not.toThrow(/private/);
  }
  expect(() => inventoryItems('external_id,kind,kind\nx,api_token,api_token')).toThrow();
  expect(() => inventoryItems('external_id,kind\nx,api_token,extra')).toThrow();
});

it('keeps quoted labels, checks source names case insensitively and leaves holders unknown', () => {
  const csv = 'external_id,kind,label,reaches\nx,api_token,"A, ""B""",bank/prod';
  expect(inventoryItems(csv)).toEqual([{ external_id: 'x', kind: 'api_token', label: 'A, "B"', status: 'active', reaches: ['bank/prod'] }]);
  expect(() => inventoryItems(csv + ';bank/PROD')).toThrow(/reaches/);
});
