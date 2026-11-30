import test from 'node:test';
import assert from 'node:assert';
import { ViewerRegistry, PROTOCOL_VERSION } from '@agent-feedback/protocol';

test('protocol version and viewer registry are available', () => {
  assert.strictEqual(typeof PROTOCOL_VERSION, 'number');
  const registry = new ViewerRegistry();
  assert.ok(registry);
});
