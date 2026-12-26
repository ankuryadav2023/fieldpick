// Reading and writing JSON without changing numbers. JavaScript cannot hold an integer above
// 9007199254740991 exactly, so a plain parse and re-write turns 1234567890123456789 into
// 1234567890123456800. Numbers like that are carried as marked strings and written back as they came.

import { randomBytes } from 'node:crypto';

// A private-use character and a value chosen at start-up, so data cannot contain the mark by accident.
const MARK = `\uE000fp${randomBytes(4).toString('hex')}:`;
const MARKED = new RegExp(`"${MARK}(-?[0-9.eE+-]+)"`, 'g');

const survives = (token) => String(Number(token)) === token;

const QUOTE = 34;
const BACKSLASH = 92;
const isNumberChar = (c) => (c >= 48 && c <= 57) || c === 45 || c === 43 || c === 46 || c === 69 || c === 101; // 0-9 - + . E e

/**
 * Wraps every number that would not survive in a marked string. It walks the text once, from left
 * to right, skipping over strings, so its time grows in step with the length whatever the text holds.
 */
function markNumbers(text) {
  const out = [];
  let copied = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === QUOTE) {
      // Jump to the closing quote: the next quote that does not follow an odd run of backslashes.
      let end = i;
      for (;;) {
        end = text.indexOf('"', end + 1);
        if (end === -1) return copied ? out.join('') + text.slice(copied) : text; // cut off inside a string
        let slashes = 0;
        while (text.charCodeAt(end - 1 - slashes) === BACKSLASH) slashes++;
        if (slashes % 2 === 0) break;
      }
      i = end + 1;
    } else if ((c >= 48 && c <= 57) || c === 45) {
      let end = i + 1;
      while (end < n && isNumberChar(text.charCodeAt(end))) end++;
      if (end - i >= 16) {
        const token = text.slice(i, end);
        if (!survives(token)) {
          out.push(text.slice(copied, i), '"', MARK, token, '"');
          copied = end;
        }
      }
      i = end;
    } else {
      i++;
    }
  }
  return copied ? out.join('') + text.slice(copied) : text;
}

export function parse(text) {
  if (!/\d{16}/.test(text)) return JSON.parse(text); // no number long enough to be at risk
  return JSON.parse(markNumbers(text));
}

export function stringify(value) {
  const text = JSON.stringify(value);
  return text === undefined || !text.includes(MARK) ? text : text.replace(MARKED, '$1');
}

/** True for a number that is being carried as text because JavaScript cannot hold it exactly. */
export const isBigNumber = (v) => typeof v === 'string' && v.startsWith(MARK);

/** The digits of such a number, as they were written. */
export const bigNumberText = (v) => v.slice(MARK.length);
