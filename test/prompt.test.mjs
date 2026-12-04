import assert from 'node:assert/strict';
import test from 'node:test';
import { balancedJsonObjects, parseEditPayload, validateAction } from '../bridge/agent/prompt.js';

test('balancedJsonObjects repairs single-backslash Windows paths', () => {
  const text = String.raw`{"request_id":"r1","action":"tool","tool":"read_file","args":{"path":"C:\Users\wumingxin\AppData\Local\Temp"}}`;
  const objects = balancedJsonObjects(text);
  assert.equal(objects.length, 1);
  assert.equal(objects[0].request_id, 'r1');
  assert.equal(objects[0].args.path, 'C:\\Users\\wumingxin\\AppData\\Local\\Temp');
});

test('validateAction normalizes path tab escapes', () => {
  const action = {
    request_id: 'r2',
    action: 'tool',
    tool: 'read_file',
    args: { path: 'C:\temp\\demo.ts' }
  };
  const value = validateAction(action, 'r2', new Map());
  assert.equal(value.args.path, 'C:\\temp\\demo.ts');
});

test('validateAction rejects wrong request_id and unknown tool', () => {
  assert.throws(() => validateAction({ request_id: 'x', action: 'finish', summary: 'ok' }, 'y', new Map()), /request_id/);
  assert.throws(() => validateAction({ request_id: 'r', action: 'tool', tool: 'nope', args: {} }, 'r', new Map()), /unknown tool/);
});

test('parseEditPayload supports multiple OLD/NEW hunks', () => {
  const edits = parseEditPayload('[[OLD]]\nfoo\n[[NEW]]\nbar\n[[OLD]]\nbaz\n[[NEW]]\nqux');
  assert.deepEqual(edits, [{ old_str: 'foo', new_str: 'bar' }, { old_str: 'baz', new_str: 'qux' }]);
});
