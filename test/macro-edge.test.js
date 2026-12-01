import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MacroEngine, DEFAULT_MACROS } from '../src/engine/macro.js';
import { shouldSuppressMacroInTechnicalContext } from '../src/engine/key-codes.js';

test('Macro casing: vn -> Việt Nam, VN -> VIỆT NAM, Vn -> Việt Nam', () => {
  const engine = new MacroEngine(DEFAULT_MACROS, { enabled: true, autoUndo: true });
  assert.equal(engine.checkExpansion('vn', ' ').expandedText, 'Việt Nam');
  assert.equal(engine.checkExpansion('VN', ' ').expandedText, 'VIỆT NAM');
  assert.equal(engine.checkExpansion('Vn', ' ').expandedText, 'Việt Nam');
});

test('Macro suppression after 2-step undo', () => {
  const engine = new MacroEngine(DEFAULT_MACROS, { enabled: true, autoUndo: true });
  engine.checkExpansion('vn', ' ');
  const u1 = engine.checkUndo('Việt Nam ');
  assert.equal(u1.undo, true);
  assert.equal(u1.step, 1);
  const u2 = engine.checkUndo('Việt Nam');
  assert.equal(u2.undo, true);
  assert.equal(u2.step, 2);
  const res = engine.checkExpansion('vn', ' ');
  assert.equal(res.match, false);
  assert.equal(res.suppressed, true);
});

test('Macro punctuation snap after space expansion', () => {
  const engine = new MacroEngine(DEFAULT_MACROS, { enabled: true, autoUndo: true });
  engine.checkExpansion('vn', ' ');
  const snap = engine.checkPunctuationSnap('.', 'Việt Nam ');
  assert.equal(snap.snap, true);
  assert.equal(snap.deleteLength, 1);
  assert.equal(snap.snappedChar, '.');
});

test('Macro suppression in technical contexts (URLs, emails, paths, function calls)', () => {
  const macroEngine = new MacroEngine([
    { trigger: 'vn', value: 'Việt Nam', enabled: true },
    { trigger: 'dc', value: 'được', enabled: true },
    { trigger: 'ko', value: 'không', enabled: true },
  ]);

  // 1. Bị chặn khi đứng liền sau dấu chấm, gạch chéo, @, gạch dưới hoặc số
  const suppressedContexts = [
    { textBeforeCaret: 'google.com.vn', delimiter: ' ' },
    { textBeforeCaret: 'https://vn', delimiter: '/' },
    { textBeforeCaret: 'https://example.com', delimiter: ' ' },
    { textBeforeCaret: 'user@vn', delimiter: '.' },
    { textBeforeCaret: 'user_vn', delimiter: ' ' },
    { textBeforeCaret: 'v1vn', delimiter: ' ' },
    { textBeforeCaret: 'dc', delimiter: '(' },
    { textBeforeCaret: 'vn', delimiter: '[' },
  ];

  for (const { textBeforeCaret, delimiter } of suppressedContexts) {
    const trigger = textBeforeCaret.match(/[\p{L}\p{M}]+$/u)?.[0] || '';
    const suppressTechnical = shouldSuppressMacroInTechnicalContext(textBeforeCaret, delimiter);
    assert.strictEqual(
      suppressTechnical,
      true,
      `Expected technical suppression for "${textBeforeCaret}" + "${delimiter}"`
    );
    const res = macroEngine.checkExpansion(trigger, delimiter, { suppressTechnical });
    assert.strictEqual(
      res.match,
      false,
      `Macro "${trigger}" must NOT expand in "${textBeforeCaret}${delimiter}"`
    );
  }

  // 2. Văn bản thông thường vẫn bung macro bình thường
  const normalSuppress = shouldSuppressMacroInTechnicalContext('người vn', ' ');
  assert.strictEqual(normalSuppress, false);
  const normalRes = macroEngine.checkExpansion('vn', ' ', { suppressTechnical: normalSuppress });
  assert.strictEqual(normalRes.match, true);
  assert.strictEqual(normalRes.expandedText, 'Việt Nam');
});
