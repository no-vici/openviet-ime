/**
 * Text Replacer and Caret / Selection Manager
 * Intercepts and replaces text in native inputs and contenteditable editors
 * with synthetic InputEvents and a ClipboardEvent('paste') adapter for Microsoft Teams Web (RoosterJS).
 *
 * @license Apache-2.0
 */

/**
 * Editors such as ProseMirror / Telegram may insert zero-width markers around
 * inline nodes. They must not break Vietnamese word extraction, and combining
 * marks (NFD tone marks) must be treated as part of the word.
 */
export const ZERO_WIDTH_TRAILING_RE = /[\u200B\u200C\u200D\u2060\uFEFF]+$/u;
const WORD_TAIL_RE = /([\p{L}\p{N}\p{M}'’]+)[\u200B\u200C\u200D\u2060\uFEFF]*$/u;

/**
 * Extract the trailing word from `text` before `offset`, ignoring any trailing
 * zero-width editor markers. `endIndex` stops before those markers so they are
 * left untouched by replacements.
 */
export function extractWordBeforeOffset(text, offset) {
  const textBefore = (text || '').slice(0, offset);
  const match = textBefore.match(WORD_TAIL_RE);
  if (!match) return { word: '', startIndex: offset, endIndex: offset };

  let word = match[1];
  let startIndex = offset - match[0].length;

  // Opening quotes are preserved: only "M'Đrắk"-style internal apostrophes are part of the word.
  if (/^['’]/.test(word) && !/^[A-Za-z]['’]/.test(word)) {
    word = word.slice(1);
    startIndex += 1;
  }

  return { word, startIndex, endIndex: startIndex + word.length };
}

const WORD_CHAR_RE = /^[\p{L}\p{N}\p{M}'’]$/u;

/**
 * Extract the full word around `offset` (both before and after caret) so arrow/click
 * cursor navigation inside a word can still edit tones/modifiers on the whole word.
 */
export function extractWordAroundOffset(text, offset) {
  const str = text || '';
  const beforeInfo = extractWordBeforeOffset(str, offset);
  let end = offset;
  while (end < str.length && WORD_CHAR_RE.test(str[end])) {
    end++;
  }
  const afterCaret = str.slice(offset, end);
  if (!beforeInfo.word && !afterCaret) {
    return { word: '', startIndex: offset, endIndex: offset, beforeCaret: '', afterCaret: '', caretOffsetInWord: 0 };
  }
  const startIndex = beforeInfo.word ? beforeInfo.startIndex : offset;
  const word = str.slice(startIndex, end);
  return {
    word,
    startIndex,
    endIndex: end,
    beforeCaret: beforeInfo.word || '',
    afterCaret,
    caretOffsetInWord: offset - startIndex
  };
}

export class TextReplacer {
  /**
   * Detect if the current page/editor is Microsoft Teams Web (RoosterJS / CKEditor)
   * which requires ClipboardEvent('paste') to safely update its internal Content Model.
   */
  isTeamsEditor(root) {
    if (typeof window !== 'undefined' && window.location) {
      const host = (window.location.hostname || '').toLowerCase();
      if (host === 'teams.microsoft.com' || host.endsWith('.teams.microsoft.com') ||
          host === 'teams.live.com' || host.endsWith('.teams.live.com') ||
          host === 'teams.cloud.microsoft' || host.endsWith('.teams.cloud.microsoft')) {
        return true;
      }
    }
    if (root && typeof root.closest === 'function') {
      if (root.closest('[data-tid*="ckeditor"], [data-tid*="message-pane-input"], .rooster-editor, .ck-editor__editable')) {
        return true;
      }
    }
    return false;
  }

  isLexicalEditor(root) {
    if (!root) return false;
    if (root.hasAttribute?.('data-lexical-editor')) return true;
    if (typeof root.closest === 'function' && root.closest('[data-lexical-editor]')) return true;
    return false;
  }

  /**
   * Replace text in a native HTMLInputElement or HTMLTextAreaElement
   * @param {HTMLInputElement|HTMLTextAreaElement} el
   * @param {number} startIndex Start index of text to replace
   * @param {number} endIndex End index of text to replace
   * @param {string} replacement New replacement text
   */
  replaceInNativeInput(el, startIndex, endIndex, replacement) {
    // Normalize replacement strictly to Unicode NFC
    const nfcReplacement = (replacement || '').normalize('NFC');
    const originalValue = el.value;
    const before = originalValue.slice(0, startIndex);
    const after = originalValue.slice(endIndex);
    const newValue = before + nfcReplacement + after;

    const newCaretPos = startIndex + nfcReplacement.length;

    // Use setRangeText if supported
    if (typeof el.setRangeText === 'function') {
      el.setRangeText(nfcReplacement, startIndex, endIndex, 'end');
    } else {
      el.value = newValue;
      el.setSelectionRange(newCaretPos, newCaretPos);
    }

    // Ensure caret is positioned accurately
    el.selectionStart = newCaretPos;
    el.selectionEnd = newCaretPos;

    // Dispatch synthetic InputEvent to trigger React / Vue / Angular change detectors
    this.dispatchSyntheticInput(el, nfcReplacement);
  }

  /**
   * Replace text in a ContentEditable container (handles regular editors, ProseMirror, Lexical, and Teams RoosterJS)
   * @param {HTMLElement} root ContentEditable root
   * @param {string} oldText String to replace
   * @param {string} newText Replacement string
   */
  replaceInContentEditable(root, oldText, newText) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;

    // Strict Unicode NFC normalization for output
    const nfcNewText = (newText || '').normalize('NFC');
    const nfcOldText = (oldText || '').normalize('NFC');
    const isTeams = this.isTeamsEditor(root);
    const isLexical = this.isLexicalEditor(root);

    // 1. Insertion with empty oldText (e.g., Auto-Capitalize or Next-Word insertion)
    if (!nfcOldText) {
      if (isTeams || isLexical) {
        try {
          const host = root.closest?.('.ck-editor__editable, [data-tid*="ckeditor"], .rooster-editor') || root;
          const currentRange = sel.getRangeAt(0);
          let staticTarget;
          try {
            staticTarget = new StaticRange({
              startContainer: currentRange.startContainer,
              startOffset: currentRange.startOffset,
              endContainer: currentRange.endContainer,
              endOffset: currentRange.endOffset
            });
          } catch {}

          const beforeInputEv = new InputEvent('beforeinput', {
            inputType: 'insertText',
            data: nfcNewText,
            bubbles: true,
            cancelable: true,
            composed: true,
            targetRanges: staticTarget ? [staticTarget] : []
          });

          if (!host.dispatchEvent(beforeInputEv)) {
            return;
          }
        } catch {}
      }

      try {
        if (document.execCommand('insertText', false, nfcNewText)) {
          // Note: In Teams or Lexical, execCommand('insertText') already dispatches a native InputEvent.
          // Emitting a redundant synthetic InputEvent causes double character insertion in complex rich editors.
          if (!isLexical && !isTeams) {
            this.dispatchSyntheticInput(root, nfcNewText);
          }
          return;
        }
      } catch {}
    }

    const range = sel.getRangeAt(0);
    let node = range.startContainer;
    let offset = range.startOffset;

    // If node is an ELEMENT_NODE (e.g. <p> container in TipTap / ProseMirror / RoosterJS), locate the text node
    if (node.nodeType === Node.ELEMENT_NODE && node.childNodes.length > 0) {
      if (offset > 0 && node.childNodes[offset - 1]) {
        let prev = node.childNodes[offset - 1];
        while (prev && prev.nodeType !== Node.TEXT_NODE && prev.lastChild) {
          prev = prev.lastChild;
        }
        if (prev && prev.nodeType === Node.TEXT_NODE) {
          node = prev;
          offset = prev.textContent.length;
        }
      } else if (node.childNodes[offset]) {
        let cur = node.childNodes[offset];
        while (cur && cur.nodeType !== Node.TEXT_NODE && cur.firstChild) {
          cur = cur.firstChild;
        }
        if (cur && cur.nodeType === Node.TEXT_NODE) {
          node = cur;
          offset = 0;
        }
      }
    }

    if (node && node.nodeType === Node.TEXT_NODE) {
      const rawText = node.textContent || '';

      // Find where oldText occurred right before cursor
      const rawBeforeCursor = rawText.slice(0, offset);
      const textBeforeCursor = rawBeforeCursor.normalize('NFC');
      if (textBeforeCursor.endsWith(nfcOldText)) {
        const nfdDelta = rawBeforeCursor.length - textBeforeCursor.length;
        const replaceStart = Math.max(0, offset - nfcOldText.length - nfdDelta);
        const newContent = (rawText.slice(0, replaceStart) + nfcNewText + rawText.slice(offset)).normalize('NFC');

        const replaceRange = document.createRange();
        replaceRange.setStart(node, replaceStart);
        replaceRange.setEnd(node, offset);

        // 2. Microsoft Teams Web (RoosterJS / CKEditor) & Lexical (WhatsApp Web) Model-backed Editors Adapter
        // Model-backed editors use an internal state tree that requires a targeted `insertText`
        // beforeinput event with `targetRanges` (StaticRange) spanning the rewritten tail.
        if (isTeams || isLexical) {
          try {
            const host = root.closest?.('.ck-editor__editable, [data-tid*="ckeditor"], .rooster-editor') || root;
            // Calculate common prefix between oldText and newText
            let head = 0;
            while (head < nfcOldText.length && head < nfcNewText.length && nfcOldText.charAt(head) === nfcNewText.charAt(head)) {
              head++;
            }
            const tailStart = replaceStart + head;
            const replacement = nfcNewText.slice(head);

            let staticTarget;
            try {
              staticTarget = new StaticRange({
                startContainer: node,
                startOffset: tailStart,
                endContainer: node,
                endOffset: offset
              });
            } catch {}

            const beforeInputEv = new InputEvent('beforeinput', {
              inputType: 'insertText',
              data: replacement,
              bubbles: true,
              cancelable: true,
              composed: true,
              targetRanges: staticTarget ? [staticTarget] : []
            });

            const claimedByEditor = !host.dispatchEvent(beforeInputEv);
            if (claimedByEditor) {
              return;
            }

            // Fallback for non-CKEditor Teams containers: selection replacement via execCommand
            sel.removeAllRanges();
            sel.addRange(replaceRange);
            if (document.execCommand('insertText', false, nfcNewText)) {
              return;
            }
          } catch {}
        }

        // 3. Standard Rich Editors (TipTap/ProseMirror, Lexical, Slate)
        try {
          sel.removeAllRanges();
          sel.addRange(replaceRange);

          if (document.execCommand('insertText', false, nfcNewText)) {
            if (!isLexical && !isTeams) {
              this.dispatchSyntheticInput(root, nfcNewText);
            }
            return;
          }
        } catch {}

        // 4. Direct DOM manipulation fallback if execCommand fails
        node.textContent = newContent;

        // Reposition caret INSIDE the text node
        const newOffset = replaceStart + nfcNewText.length;
        const newRange = document.createRange();
        newRange.setStart(node, Math.min(newOffset, newContent.length));
        newRange.collapse(true);

        sel.removeAllRanges();
        sel.addRange(newRange);

        this.dispatchSyntheticInput(root, nfcNewText);
        return;
      }
    }

    // Fallback: insert text node & position cursor INSIDE the textNode
    const textNode = document.createTextNode(nfcNewText);
    range.deleteContents();
    range.insertNode(textNode);
    const newRange = document.createRange();
    newRange.setStart(textNode, textNode.length);
    newRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(newRange);

    this.dispatchSyntheticInput(root, nfcNewText);
  }

  /**
   * Dispatch synthetic beforeinput event for modern rich editors (TipTap / ProseMirror)
   */
  dispatchBeforeInput(element, insertedText, targetRange) {
    if (typeof InputEvent !== 'function') return;
    try {
      const init = {
        bubbles: true,
        cancelable: true,
        inputType: 'insertReplacementText',
        data: insertedText
      };
      if (targetRange && typeof InputEvent.prototype.getTargetRanges === 'function') {
        init.targetRanges = [targetRange];
      }
      const beforeInputEvent = new InputEvent('beforeinput', init);
      element.dispatchEvent(beforeInputEvent);
    } catch {}
  }

  /**
   * Dispatch synthetic InputEvent and Event('change')
   */
  dispatchSyntheticInput(element, insertedText) {
    let inputEvent;
    try {
      inputEvent = new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: insertedText
      });
    } catch {
      inputEvent = document.createEvent('Event');
      inputEvent.initEvent('input', true, true);
    }

    element.dispatchEvent(inputEvent);
  }

  /**
   * Extract recent word buffer before caret from native input
   */
  extractNativeWordBuffer(el) {
    const pos = el.selectionStart ?? el.value.length;
    return extractWordBeforeOffset(el.value || '', pos);
  }

  /**
   * Extract full word around caret from native input
   */
  extractNativeWordAroundCaret(el) {
    const pos = el.selectionStart ?? el.value.length;
    return extractWordAroundOffset(el.value || '', pos);
  }

  /**
   * Extract recent word buffer before caret from ContentEditable
   * Supports TEXT_NODE as well as ELEMENT_NODE containers (ProseMirror / TipTap)
   */
  extractContentEditableWordBuffer() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return { word: '' };

    const range = sel.getRangeAt(0);
    let node = range.startContainer;
    let offset = range.startOffset;

    if (node.nodeType === Node.ELEMENT_NODE && node.childNodes.length > 0) {
      if (offset > 0 && node.childNodes[offset - 1]) {
        let prev = node.childNodes[offset - 1];
        while (prev && prev.nodeType !== Node.TEXT_NODE && prev.lastChild) {
          prev = prev.lastChild;
        }
        if (prev && prev.nodeType === Node.TEXT_NODE) {
          node = prev;
          offset = prev.textContent.length;
        }
      } else if (node.childNodes[offset]) {
        let cur = node.childNodes[offset];
        while (cur && cur.nodeType !== Node.TEXT_NODE && cur.firstChild) {
          cur = cur.firstChild;
        }
        if (cur && cur.nodeType === Node.TEXT_NODE) {
          node = cur;
          offset = 0;
        }
      }
    }

    if (node && node.nodeType === Node.TEXT_NODE) {
      const extracted = extractWordBeforeOffset(node.textContent || '', offset);
      if (extracted.word) {
        return {
          ...extracted,
          textNode: node
        };
      }
    }
    return { word: '' };
  }

  /**
   * Extract full word around caret from ContentEditable
   */
  extractContentEditableWordAroundCaret() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return { word: '' };

    const range = sel.getRangeAt(0);
    let node = range.startContainer;
    let offset = range.startOffset;

    if (node.nodeType === Node.ELEMENT_NODE && node.childNodes.length > 0) {
      if (offset > 0 && node.childNodes[offset - 1]) {
        let prev = node.childNodes[offset - 1];
        while (prev && prev.nodeType !== Node.TEXT_NODE && prev.lastChild) {
          prev = prev.lastChild;
        }
        if (prev && prev.nodeType === Node.TEXT_NODE) {
          node = prev;
          offset = prev.textContent.length;
        }
      } else if (node.childNodes[offset]) {
        let cur = node.childNodes[offset];
        while (cur && cur.nodeType !== Node.TEXT_NODE && cur.firstChild) {
          cur = cur.firstChild;
        }
        if (cur && cur.nodeType === Node.TEXT_NODE) {
          node = cur;
          offset = 0;
        }
      }
    }

    if (node && node.nodeType === Node.TEXT_NODE) {
      const extracted = extractWordAroundOffset(node.textContent || '', offset);
      if (extracted.word) {
        return {
          ...extracted,
          textNode: node
        };
      }
    }
    return { word: '' };
  }

  /**
   * Replace an explicit [startIndex, endIndex] range inside a ContentEditable textNode
   */
  replaceContentEditableRange(root, textNode, startIndex, endIndex, newText) {
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return;
    const sel = window.getSelection();
    if (!sel) return;
    const nfcNewText = (newText || '').normalize('NFC');
    const content = textNode.textContent || '';
    const newContent = content.slice(0, startIndex) + nfcNewText + content.slice(endIndex);
    textNode.textContent = newContent;
    const newOffset = Math.min(startIndex + nfcNewText.length, newContent.length);
    const newRange = document.createRange();
    newRange.setStart(textNode, newOffset);
    newRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(newRange);
    this.dispatchSyntheticInput(root, nfcNewText);
  }
}
