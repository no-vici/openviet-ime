import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUrlOrEmailOrCode, isImeCompositionEvent, isDelimiter, isLeadingSlashCommandToken, IME_METHOD } from '../src/engine/key-codes.js';
import { AvimEngine } from '../src/engine/avim.js';

test('URL/code guard: https URL is guarded', () => {
  assert.equal(isUrlOrEmailOrCode('https://example.com/path'), true);
});

test('URL/code guard: email is guarded', () => {
  assert.equal(isUrlOrEmailOrCode('user@example.com'), true);
});

test('URL/code guard: snake_case is guarded', () => {
  assert.equal(isUrlOrEmailOrCode('user_name'), true);
});

test('URL/code guard: kebab-case is guarded', () => {
  assert.equal(isUrlOrEmailOrCode('btn-primary'), true);
});

test('URL/code guard: dot property access is guarded', () => {
  assert.equal(isUrlOrEmailOrCode('console.log'), true);
});

test('URL/code guard: camelCase identifier is guarded', () => {
  assert.equal(isUrlOrEmailOrCode('useState'), true);
});

test('URL/code guard: normal Vietnamese word is not guarded', () => {
  assert.equal(isUrlOrEmailOrCode('tieng'), false);
});

test('context guards: typing, OS IME composition and Vietnamese punctuation', () => {
  assert.equal(isUrlOrEmailOrCode('viet', 'viet', 'n'), false);

  // docs/references/dau_phay_trong_tv_7378.pdf lists dấu chấm lửng (…) and
  // dấu ngang (–) among Vietnamese punctuation; both must commit the word.
  assert.equal(isDelimiter('…'), true);
  assert.equal(isDelimiter('–'), true);
  assert.equal(isDelimiter('—'), true);
  assert.equal(isDelimiter('→'), false);

  // MDN: isComposing covers most browsers; keyCode 229 covers Firefox edges.
  assert.equal(isImeCompositionEvent({ isComposing: true }), true);
  assert.equal(isImeCompositionEvent({ keyCode: 229 }), true);
  assert.equal(isImeCompositionEvent({ isComposing: false, keyCode: 229 }), true);

  // Plain Telex keystrokes (and synthetic Playwright events) must pass through.
  assert.equal(isImeCompositionEvent({ isComposing: false, keyCode: 83, key: 's' }), false);
  assert.equal(isImeCompositionEvent({}), false);
  assert.equal(isImeCompositionEvent(null), false);
});

test('Leading slash command & Unix path token protection (/compact, /aws, /os, /usr)', () => {
  // Các slash command và thư mục Unix phổ biến phải được nhận diện để bảo vệ nguyên bản
  assert.strictEqual(isLeadingSlashCommandToken('/compact', 'compact'), true);
  assert.strictEqual(isLeadingSlashCommandToken('/aws', 'aws'), true);
  assert.strictEqual(isLeadingSlashCommandToken('/os', 'os'), true);
  assert.strictEqual(isLeadingSlashCommandToken('/if', 'if'), true);
  assert.strictEqual(isLeadingSlashCommandToken('/as', 'as'), true);
  assert.strictEqual(isLeadingSlashCommandToken('gõ lệnh /compact', 'compact'), true);

  // Từ bình thường không có dấu '/' ở đầu token không bị nhầm là slash command
  assert.strictEqual(isLeadingSlashCommandToken('compact', 'compact'), false);
  assert.strictEqual(isLeadingSlashCommandToken('as', 'as'), false);
  assert.strictEqual(isLeadingSlashCommandToken('/chào', 'chào'), false);
});

test('Retroactive English anchor restoration & Vietnamese loanword guard', () => {
  const engine = new AvimEngine({
    method: IME_METHOD.TELEX,
    autoRestoreEnglish: true,
    spellCheck: true,
  });

  // 1. Cụm tiếng Anh bắt đầu bằng từ va chạm ngắn ("this is a test") -> lùi ngược khôi phục toàn bộ cụm
  const retro = engine.retroRestoreEnglishAnchors('thí í a test', 'test');
  assert.deepStrictEqual(retro, {
    oldPhrase: 'thí í a ',
    newPhrase: 'this is a ',
  });

  // 2. Bảo toàn viết hoa đầu câu ("This is a test" -> "Thí í a test" -> "This is a test")
  const retroCap = engine.retroRestoreEnglishAnchors('Thí í a test', 'test');
  assert.deepStrictEqual(retroCap, {
    oldPhrase: 'Thí í a ',
    newPhrase: 'This is a ',
  });

  // 3. Từ mượn công nghệ xen vào câu tiếng Việt ("file", "server", "deploy") KHÔNG kích hoạt khôi phục ngược
  const loanwordCheck = engine.retroRestoreEnglishAnchors('thí file', 'file');
  assert.strictEqual(loanwordCheck, null);

  // 4. Từ tiếng Việt đứng trước ("anh is test") chặn chuỗi neo, chỉ khôi phục phần neo tiếng Anh liền kề
  const partialRetro = engine.retroRestoreEnglishAnchors('anh í test', 'test');
  assert.deepStrictEqual(partialRetro, {
    oldPhrase: 'í ',
    newPhrase: 'is ',
  });
});
