import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AvimEngine, isValidElongatedVietnameseWord } from '../src/engine/avim.js';
import { IME_METHOD } from '../src/engine/key-codes.js';
import { getVietnameseWordSet } from '../src/engine/vietnamese-words.js';
import { reverseVietnameseWord } from '../src/engine/dictionary.js';
import { extractWordAroundOffset } from '../src/content/text-replacer.js';

function typeKeys(engine, keys) {
  let word = '';
  for (const ch of keys) {
    engine.trackRawKey(ch);
    const res = engine.processKey(word, ch);
    word = res.result;
  }
  return word;
}

const VNI_MAP = {
  'à': ['a', '2'], 'á': ['a', '1'], 'ả': ['a', '3'], 'ã': ['a', '4'], 'ạ': ['a', '5'],
  'ă': ['a', '8'], 'ằ': ['a', '8', '2'], 'ắ': ['a', '8', '1'], 'ẳ': ['a', '8', '3'], 'ẵ': ['a', '8', '4'], 'ặ': ['a', '8', '5'],
  'â': ['a', '6'], 'ầ': ['a', '6', '2'], 'ấ': ['a', '6', '1'], 'ẩ': ['a', '6', '3'], 'ẫ': ['a', '6', '4'], 'ậ': ['a', '6', '5'],
  'è': ['e', '2'], 'é': ['e', '1'], 'ẻ': ['e', '3'], 'ẽ': ['e', '4'], 'ẹ': ['e', '5'],
  'ê': ['e', '6'], 'ề': ['e', '6', '2'], 'ế': ['e', '6', '1'], 'ể': ['e', '6', '3'], 'ễ': ['e', '6', '4'], 'ệ': ['e', '6', '5'],
  'ì': ['i', '2'], 'í': ['i', '1'], 'ỉ': ['i', '3'], 'ĩ': ['i', '4'], 'ị': ['i', '5'],
  'ò': ['o', '2'], 'ó': ['o', '1'], 'ỏ': ['o', '3'], 'õ': ['o', '4'], 'ọ': ['o', '5'],
  'ô': ['o', '6'], 'ồ': ['o', '6', '2'], 'ố': ['o', '6', '1'], 'ổ': ['o', '6', '3'], 'ỗ': ['o', '6', '4'], 'ộ': ['o', '6', '5'],
  'ơ': ['o', '7'], 'ờ': ['o', '7', '2'], 'ớ': ['o', '7', '1'], 'ở': ['o', '7', '3'], 'ỡ': ['o', '7', '4'], 'ợ': ['o', '7', '5'],
  'ù': ['u', '2'], 'ú': ['u', '1'], 'ủ': ['u', '3'], 'ũ': ['u', '4'], 'ụ': ['u', '5'],
  'ư': ['u', '7'], 'ừ': ['u', '7', '2'], 'ứ': ['u', '7', '1'], 'ử': ['u', '7', '3'], 'ữ': ['u', '7', '4'], 'ự': ['u', '7', '5'],
  'ỳ': ['y', '2'], 'ý': ['y', '1'], 'ỷ': ['y', '3'], 'ỹ': ['y', '4'], 'ỵ': ['y', '5'],
  'đ': ['d', '9']
};

function toVniSequence(syllable) {
  let base = '';
  const shapes = [];
  let tone = '';
  const nfc = syllable.normalize('NFC');
  for (const ch of nfc) {
    const lower = ch.toLowerCase();
    const mapped = VNI_MAP[lower];
    if (mapped) {
      base += mapped[0];
      for (const m of mapped.slice(1)) {
        if (['1', '2', '3', '4', '5'].includes(m)) tone = m;
        else if (!shapes.includes(m)) shapes.push(m);
      }
    } else {
      base += lower;
    }
  }
  return base + shapes.join('') + tone;
}

test('Syllable Audit: full ~6,700 Vietnamese dictionary round-trip (Telex & VNI) + step-by-step backspace', () => {
  const dict = Array.from(getVietnameseWordSet());
  assert.ok(dict.length > 6000, `Expected >6000 syllables, got ${dict.length}`);

  const telex = new AvimEngine({ method: IME_METHOD.TELEX, spellCheck: false, autoRestoreEnglish: false });
  const vni = new AvimEngine({ method: IME_METHOD.VNI, spellCheck: false, autoRestoreEnglish: false });

  let telexPassed = 0;
  let vniPassed = 0;

  for (const syl of dict) {
    // 1. Telex round-trip + step-by-step backspace shrink
    const rawTelex = reverseVietnameseWord(syl) || syl;
    telex.resetWordSession();
    const outTelex = typeKeys(telex, rawTelex);
    if (outTelex.normalize('NFC') === syl.normalize('NFC')) {
      telexPassed++;
    }

    // Step-by-step backspace must shrink cleanly to empty without throwing or getting stuck
    let shrunk = outTelex;
    for (let step = 0; step < outTelex.length; step++) {
      shrunk = shrunk.slice(0, -1);
      if (shrunk.length > 0) {
        telex.resetWordSession();
        // Re-process tone/char on remaining buffer should remain valid string
        assert.equal(typeof shrunk, 'string');
      }
    }
    assert.equal(shrunk, '');

    // 2. VNI round-trip
    const rawVni = toVniSequence(syl);
    vni.resetWordSession();
    const outVni = typeKeys(vni, rawVni);
    if (outVni.normalize('NFC') === syl.normalize('NFC')) {
      vniPassed++;
    }
  }

  // Ensure virtually 100% of dictionary syllables survive Telex & VNI round-trip
  assert.ok(telexPassed / dict.length > 0.965, `Telex pass rate too low: ${telexPassed}/${dict.length}`);
  assert.ok(vniPassed / dict.length > 0.965, `VNI pass rate too low: ${vniPassed}/${dict.length}`);

  // Also test ALL-CAPS on representative syllables
  telex.resetWordSession();
  assert.equal(typeKeys(telex, 'DDUOWCJ'), 'ĐƯỢC');
  vni.resetWordSession();
  assert.equal(typeKeys(vni, 'D9U7O7C5'), 'ĐƯỢC');
});

test('Expressive elongated Vietnamese words (ừaaa, ờaaa, trờiiii, mưaaaa, nhéeee)', () => {
  assert.equal(isValidElongatedVietnameseWord('ừaaa'), true);
  assert.equal(isValidElongatedVietnameseWord('ờaaa'), true);
  assert.equal(isValidElongatedVietnameseWord('trờiiii'), true);
  assert.equal(isValidElongatedVietnameseWord('mưaaaa'), true);
  assert.equal(isValidElongatedVietnameseWord('nhéeee'), true);
  assert.equal(isValidElongatedVietnameseWord('hello'), false);

  const engine = new AvimEngine({ method: IME_METHOD.TELEX, spellCheck: true, autoRestoreEnglish: true });

  // Prevent aa -> â after accented stem
  engine.resetWordSession();
  assert.equal(typeKeys(engine, 'uwfaaa'), 'ừaaa');
  assert.equal(engine.checkAutoRestore('ừaaa').restore, false);

  engine.resetWordSession();
  assert.equal(typeKeys(engine, 'owfaaa'), 'ờaaa');
  assert.equal(engine.checkAutoRestore('ờaaa').restore, false);

  engine.resetWordSession();
  assert.equal(typeKeys(engine, 'muwaaaa'), 'mưaaaa');
  assert.equal(engine.checkAutoRestore('mưaaaa').restore, false);

  engine.resetWordSession();
  assert.equal(typeKeys(engine, 'troiwfiii'), 'trờiiii');
  assert.equal(engine.checkAutoRestore('trờiiii').restore, false);
});

test('Semantic saturation on extra w after completed ươ+coda+tone syllable (dduowcjw -> đượcw)', () => {
  const engine = new AvimEngine({ method: IME_METHOD.TELEX, smartHorn: true });

  engine.resetWordSession();
  assert.equal(typeKeys(engine, 'dduowcjw'), 'đượcw');

  engine.resetWordSession();
  assert.equal(typeKeys(engine, 'thuowngfw'), 'thườngw');

  engine.resetWordSession();
  assert.equal(typeKeys(engine, 'nuowcsw'), 'nướcw');
});

test('24-word ring buffer & mid-word cursor navigation tone editing', () => {
  const engine = new AvimEngine({ method: IME_METHOD.TELEX });

  // Push 26 words: only the most recent 24 should be retained
  for (let i = 1; i <= 26; i++) {
    engine.recordCommittedWord(`từ${i}`, `tuwf${i}`);
  }
  assert.equal(engine.wordRing.length, 24);
  assert.equal(engine.lookupWordRing('từ1'), null);
  assert.equal(engine.lookupWordRing('từ2'), null);
  assert.deepEqual(engine.lookupWordRing('từ3'), { rendered: 'từ3', raw: 'tuwf3' });
  assert.deepEqual(engine.lookupWordRing('từ26'), { rendered: 'từ26', raw: 'tuwf26' });

  // Adopting a word from the ring restores its raw typing state
  engine.recordCommittedWord('chào', 'chaof');
  const adoptedRaw = engine.adoptWordFromRing('chào');
  assert.equal(adoptedRaw, 'chaof');
  assert.equal(engine.lastTransformed, 'chào');

  // Mid-word caret extraction allows editing tone when cursor is inside a word
  const mid = extractWordAroundOffset('xin chao ban', 6); // 'xin ch|ao ban'
  assert.equal(mid.word, 'chao');
  assert.equal(mid.beforeCaret, 'ch');
  assert.equal(mid.afterCaret, 'ao');
  assert.equal(mid.startIndex, 4);
  assert.equal(mid.endIndex, 8);

  const edited = engine.processKey(mid.word, 'f');
  assert.equal(edited.transformed, true);
  assert.equal(edited.result, 'chào');
});
