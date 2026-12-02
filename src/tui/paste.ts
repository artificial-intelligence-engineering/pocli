/**
 * paste.ts
 *
 * Bracketed paste stream parser (\x1b[?2004h / \x1b[200~...\x1b[201~),
 * multi-line / large-paste sanitization, and OpenCode-style `[Pasted ~N lines]`
 * collapsible token management for the PoCli Ink TUI.
 */

import { wrapTextLines } from './chat-scrolling.js';

export const ENABLE_BRACKETED_PASTE_SEQ = '\x1b[?2004h';
export const DISABLE_BRACKETED_PASTE_SEQ = '\x1b[?2004l';

export const BRACKETED_PASTE_START = '\x1b[200~';
export const BRACKETED_PASTE_END = '\x1b[201~';

/** Collapse into `[Pasted ~N lines]` when >= 3 lines OR >= 150 characters. */
export const PASTE_COLLAPSE_MIN_LINES = 3;
export const PASTE_COLLAPSE_MIN_CHARS = 150;
export const PASTE_CHARS_PER_ESTIMATED_LINE = 80;

export const PASTE_TOKEN_REGEX = /\[Pasted ~\d+ lines(?:\s*#\d+)?\]/g;
const TRAILING_PASTE_TOKEN_REGEX = /\[Pasted ~\d+ lines(?:\s*#\d+)?\]$/;

export interface PastedChunkEntry {
  token: string;
  content: string;
  approxLines: number;
}

export interface PromptLineSegment {
  text: string;
  isPasteBadge: boolean;
}

/**
 * Normalizes pasted text so raw carriage returns (\r), tabs (\t), or stray
 * bracketed-paste markers can never corrupt Ink's line layout.
 */
export function sanitizePastedText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\x1b\[20[01]~/g, '')
    .replace(/^\[200~|\[201~$/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

/**
 * Estimates the visual line count shown inside `[Pasted ~N lines]`.
 */
export function estimatePasteLines(sanitized: string): number {
  if (!sanitized) return 0;
  const explicitLines = sanitized.split('\n').length;
  const wrappedEstimate = Math.max(
    1,
    Math.ceil(sanitized.length / PASTE_CHARS_PER_ESTIMATED_LINE),
  );
  return Math.max(explicitLines, wrappedEstimate);
}

/**
 * Returns true if the sanitized paste should collapse into `[Pasted ~N lines]`.
 */
export function shouldCollapsePaste(sanitized: string): boolean {
  if (!sanitized) return false;
  const explicitLines = sanitized.split('\n').length;
  return (
    explicitLines >= PASTE_COLLAPSE_MIN_LINES ||
    sanitized.length >= PASTE_COLLAPSE_MIN_CHARS
  );
}

export function buildPasteToken(approxLines: number, duplicateIndex = 1): string {
  return duplicateIndex > 1
    ? `[Pasted ~${approxLines} lines #${duplicateIndex}]`
    : `[Pasted ~${approxLines} lines]`;
}

/**
 * Appends pasted text to the current prompt input:
 * - Short pastes (< 3 lines and < 150 chars) are sanitized and inserted inline.
 * - Multi-line (>= 3 lines) or long (>= 150 chars) pastes collapse into an
 *   OpenCode-style `[Pasted ~N lines]` token while storing the full text.
 */
export function appendPastedPromptText(
  currentInput: string,
  currentEntries: PastedChunkEntry[],
  rawPasted: string,
): {
  nextInput: string;
  nextEntries: PastedChunkEntry[];
  collapsed: boolean;
  token?: string;
} {
  const sanitized = sanitizePastedText(rawPasted);
  const activeEntries = currentEntries.filter((e) =>
    currentInput.includes(e.token),
  );

  if (!sanitized) {
    return {
      nextInput: currentInput,
      nextEntries: activeEntries,
      collapsed: false,
    };
  }

  if (!shouldCollapsePaste(sanitized)) {
    return {
      nextInput: currentInput + sanitized,
      nextEntries: activeEntries,
      collapsed: false,
    };
  }

  const approxLines = estimatePasteLines(sanitized);
  let dupIdx = 1;
  let token = buildPasteToken(approxLines, dupIdx);
  while (
    currentInput.includes(token) ||
    activeEntries.some((e) => e.token === token)
  ) {
    dupIdx += 1;
    token = buildPasteToken(approxLines, dupIdx);
  }

  const entry: PastedChunkEntry = {
    token,
    content: sanitized,
    approxLines,
  };

  return {
    nextInput: currentInput + token,
    nextEntries: [...activeEntries, entry],
    collapsed: true,
    token,
  };
}

/**
 * Replaces all `[Pasted ~N lines]` tokens in `inputValue` with their original
 * full multi-line pasted content in a single pass.
 */
export function expandPastedTokens(
  inputValue: string,
  entries: PastedChunkEntry[],
): string {
  if (!inputValue || entries.length === 0) return inputValue;
  const lookup = new Map<string, string>();
  for (const entry of entries) {
    lookup.set(entry.token, entry.content);
  }
  return inputValue.replace(
    PASTE_TOKEN_REGEX,
    (match) => lookup.get(match) ?? match,
  );
}

/**
 * Deletes either an entire trailing `[Pasted ~N lines]` token at once or the
 * last Unicode code point, pruning any removed tokens from `entries`.
 */
export function deleteTrailingCharOrPasteToken(
  inputValue: string,
  entries: PastedChunkEntry[],
): {
  nextInput: string;
  nextEntries: PastedChunkEntry[];
} {
  if (!inputValue) {
    return { nextInput: '', nextEntries: [] };
  }

  const trailingMatch = inputValue.match(TRAILING_PASTE_TOKEN_REGEX);
  let nextInput: string;
  if (trailingMatch) {
    nextInput = inputValue.slice(0, inputValue.length - trailingMatch[0].length);
  } else {
    const chars = Array.from(inputValue);
    chars.pop();
    nextInput = chars.join('');
  }

  const nextEntries = entries.filter((e) => nextInput.includes(e.token));
  return { nextInput, nextEntries };
}

/**
 * Wraps prompt text across lines while keeping `[Pasted ~N lines]` tokens
 * intact as unbreakable badges whenever `maxCols` permits.
 */
export function wrapPromptLines(text: string, maxCols: number): string[] {
  if (!text) return [''];
  const NBSP_PLACEHOLDER = '\u0000';
  const protectedText = text.replace(PASTE_TOKEN_REGEX, (token) =>
    token.replace(/ /g, NBSP_PLACEHOLDER),
  );
  return wrapTextLines(protectedText, maxCols).map((line) =>
    line.replace(/\u0000/g, ' '),
  );
}

/**
 * Splits a single prompt line into normal text segments and `[Pasted ~N lines]`
 * badge segments for highlighted rendering.
 */
export function splitPromptLineSegments(line: string): PromptLineSegment[] {
  if (!line) return [{ text: '', isPasteBadge: false }];
  const segments: PromptLineSegment[] = [];
  let lastIndex = 0;

  for (const match of line.matchAll(PASTE_TOKEN_REGEX)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      segments.push({
        text: line.slice(lastIndex, idx),
        isPasteBadge: false,
      });
    }
    segments.push({
      text: match[0],
      isPasteBadge: true,
    });
    lastIndex = idx + match[0].length;
  }

  if (lastIndex < line.length) {
    segments.push({
      text: line.slice(lastIndex),
      isPasteBadge: false,
    });
  }

  return segments.length > 0
    ? segments
    : [{ text: line, isPasteBadge: false }];
}

/**
 * Returns true if an `input` string from Ink's `useInput` looks like a stripped
 * terminal CSI escape sequence (e.g. `[27;5;9~`, `[1;5A`, `[<0;10;20M`) rather
 * than genuine user text starting with `[`.
 */
export function isStrippedTerminalEscape(input: string): boolean {
  if (!input) return false;
  if (input.startsWith('\x1b')) return true;
  return /^\[[0-9;?<>]*[~uIABCDEFHPQSZmM]$/.test(input);
}

/**
 * Stateful parser for xterm Bracketed Paste Mode (`\x1b[200~` ... `\x1b[201~`).
 * Safely reassembles large pastes split across multiple `stdin` chunks.
 */
export class BracketedPasteParser {
  private inPaste = false;
  private buffer = '';

  public isActive(): boolean {
    return this.inPaste;
  }

  /**
   * Feeds a raw `stdin` chunk. If the chunk starts, continues, or finishes a
   * bracketed paste, `consumed` is true so `useInput` will ignore raw `\r`/`\t`.
   */
  public feed(chunk: string): {
    consumed: boolean;
    completedPastes: string[];
    leadingText: string;
    trailingText: string;
  } {
    if (!this.inPaste && !chunk.includes(BRACKETED_PASTE_START)) {
      return {
        consumed: false,
        completedPastes: [],
        leadingText: '',
        trailingText: '',
      };
    }

    const completedPastes: string[] = [];
    let leadingText = '';
    let trailingText = '';
    let cursor = chunk;

    while (cursor.length > 0) {
      if (!this.inPaste) {
        const startIdx = cursor.indexOf(BRACKETED_PASTE_START);
        if (startIdx === -1) {
          trailingText += cursor;
          break;
        }
        if (startIdx > 0) {
          leadingText += cursor.slice(0, startIdx);
        }
        this.inPaste = true;
        this.buffer = '';
        cursor = cursor.slice(startIdx + BRACKETED_PASTE_START.length);
      } else {
        this.buffer += cursor;
        cursor = '';
        const endIdx = this.buffer.indexOf(BRACKETED_PASTE_END);
        if (endIdx !== -1) {
          const pasted = this.buffer.slice(0, endIdx);
          completedPastes.push(pasted);
          const rest = this.buffer.slice(endIdx + BRACKETED_PASTE_END.length);
          this.inPaste = false;
          this.buffer = '';
          cursor = rest;
        }
      }
    }

    return {
      consumed: true,
      completedPastes,
      leadingText,
      trailingText,
    };
  }

  /**
   * Safety flush if a terminal/multiplexer drops the closing `\x1b[201~` marker.
   */
  public flushIncomplete(): string | null {
    if (!this.inPaste) return null;
    const pending = this.buffer;
    this.inPaste = false;
    this.buffer = '';
    return pending;
  }
}
