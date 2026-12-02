import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  appendPastedPromptText,
  BracketedPasteParser,
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  deleteTrailingCharOrPasteToken,
  expandPastedTokens,
  isStrippedTerminalEscape,
  sanitizePastedText,
  splitPromptLineSegments,
  wrapPromptLines,
} from '../src/tui/paste.js';
import { PoCliDatabase } from '../src/storage/database.js';
import { PoCliOrchestrator } from '../src/runtime/orchestrator.js';
import {
  HeadlessCliRunner,
  runVirtualTuiSession,
} from '../src/runtime/headless-runner.js';

describe('TUI Paste Handling & OpenCode [Pasted ~N lines] Collapse', () => {
  describe('Unit: paste.ts helpers & BracketedPasteParser', () => {
    it('1. sanitizePastedText converts CRLF, CR, and tabs cleanly without leaving raw \\r', () => {
      const raw = '\x1b[200~line 1\r\nline 2\r\tindented\x07\x1b[201~';
      const cleaned = sanitizePastedText(raw);
      expect(cleaned).toBe('line 1\nline 2\n  indented');
      expect(cleaned.includes('\r')).toBe(false);
      expect(cleaned.includes('\t')).toBe(false);
    });

    it('2. keeps short 1-2 line pastes (< 150 chars) inline without collapsing', () => {
      const res = appendPastedPromptText('Hola: ', [], 'linea uno\rlinea dos');
      expect(res.collapsed).toBe(false);
      expect(res.nextInput).toBe('Hola: linea uno\nlinea dos');
      expect(res.nextEntries).toEqual([]);
    });

    it('3. collapses multi-line pastes (>= 3 lines) into [Pasted ~N lines] and expands on submit', () => {
      const sevenLines = [
        'function add(a: number, b: number) {',
        '  const sum = a + b;',
        '  if (Number.isNaN(sum)) {',
        '    throw new Error("Invalid numbers");',
        '  }',
        '  return sum;',
        '}',
      ].join('\r\n');

      const res = appendPastedPromptText('Revisa esto: ', [], sevenLines);
      expect(res.collapsed).toBe(true);
      expect(res.token).toBe('[Pasted ~7 lines]');
      expect(res.nextInput).toBe('Revisa esto: [Pasted ~7 lines]');
      expect(res.nextEntries.length).toBe(1);

      const finalDraft = `${res.nextInput} por favor`;
      const expanded = expandPastedTokens(finalDraft, res.nextEntries);
      expect(expanded).toContain('function add(a: number, b: number) {');
      expect(expanded).toContain('return sum;\n} por favor');
      expect(expanded.includes('\r')).toBe(false);
    });

    it('4. collapses single-line pastes exceeding 150 characters into [Pasted ~N lines]', () => {
      const longParagraph = 'A'.repeat(250);
      const res = appendPastedPromptText('', [], longParagraph);
      expect(res.collapsed).toBe(true);
      // ceil(250 / 80) = 4
      expect(res.token).toBe('[Pasted ~4 lines]');
      expect(expandPastedTokens(res.nextInput, res.nextEntries)).toBe(longParagraph);
    });

    it('5. disambiguates multiple collapsed pastes with the same line count and deletes atomically on Backspace', () => {
      const blockA = 'a1\na2\na3\na4';
      const blockB = 'b1\nb2\nb3\nb4';

      const step1 = appendPastedPromptText('', [], blockA);
      expect(step1.token).toBe('[Pasted ~4 lines]');

      const step2 = appendPastedPromptText(
        `${step1.nextInput} vs `,
        step1.nextEntries,
        blockB,
      );
      expect(step2.token).toBe('[Pasted ~4 lines #2]');
      expect(step2.nextInput).toBe('[Pasted ~4 lines] vs [Pasted ~4 lines #2]');

      expect(expandPastedTokens(step2.nextInput, step2.nextEntries)).toBe(
        `${blockA} vs ${blockB}`,
      );

      // Single Backspace removes the entire trailing `[Pasted ~4 lines #2]` badge
      const afterBs = deleteTrailingCharOrPasteToken(
        step2.nextInput,
        step2.nextEntries,
      );
      expect(afterBs.nextInput).toBe('[Pasted ~4 lines] vs ');
      expect(afterBs.nextEntries.length).toBe(1);
      expect(afterBs.nextEntries[0].token).toBe('[Pasted ~4 lines]');
    });

    it('6. wrapPromptLines and splitPromptLineSegments keep [Pasted ~7 lines] unbroken and highlighted', () => {
      const draft = 'Analiza este bloque con cuidado [Pasted ~7 lines] ahora mismo';
      const wrapped = wrapPromptLines(draft, 38);
      expect(wrapped.some((l) => l.includes('[Pasted ~7 lines]'))).toBe(true);

      const badgeLine = wrapped.find((l) => l.includes('[Pasted ~7 lines]'))!;
      const segments = splitPromptLineSegments(badgeLine);
      expect(
        segments.some(
          (s) => s.isPasteBadge && s.text === '[Pasted ~7 lines]',
        ),
      ).toBe(true);
    });

    it('7. isStrippedTerminalEscape distinguishes real CSI codes from bracketed user text', () => {
      expect(isStrippedTerminalEscape('[27;5;9~')).toBe(true);
      expect(isStrippedTerminalEscape('\x1b[A')).toBe(true);
      expect(isStrippedTerminalEscape('[1, 2, 3];')).toBe(false);
      expect(isStrippedTerminalEscape('[Link](~/path)')).toBe(false);
    });

    it('8. BracketedPasteParser reassembles multi-chunk pastes containing \\r and \\t', () => {
      const parser = new BracketedPasteParser();
      const c1 = parser.feed(`${BRACKETED_PASTE_START}first line\r`);
      expect(c1.consumed).toBe(true);
      expect(c1.completedPastes).toEqual([]);
      expect(parser.isActive()).toBe(true);

      const c2 = parser.feed('\tsecond line\rthird line\x1b[20');
      expect(c2.consumed).toBe(true);
      expect(c2.completedPastes).toEqual([]);
      expect(parser.isActive()).toBe(true);

      const c3 = parser.feed('1~');
      expect(c3.consumed).toBe(true);
      expect(parser.isActive()).toBe(false);
      expect(c3.completedPastes).toEqual([
        'first line\r\tsecond line\rthird line',
      ]);
    });
  });

  describe('Integration: Real Ink CommandCenterApp Virtual TUI Paste', () => {
    let tmpDir: string;
    let db: PoCliDatabase;
    let orchestrator: PoCliOrchestrator;
    let runner: HeadlessCliRunner;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocli-paste-test-'));
      const dbPath = path.join(tmpDir, 'pocli.sqlite');
      db = new PoCliDatabase(dbPath);
      db.updateSettings({ workDir: tmpDir, language: 'es' });
      orchestrator = new PoCliOrchestrator(db);
      runner = new HeadlessCliRunner(orchestrator);
    });

    afterEach(async () => {
      await orchestrator.stopAllWorkers();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('9. renders [Pasted ~7 lines] in agent prompt without prematurely submitting on \\r, then sends full text on Enter', async () => {
      const wsDir = path.join(tmpDir, 'ws-paste-tui');
      const proj = runner.ensureProject({
        projectName: 'PasteDemo',
        workspaceDir: wsDir,
        useDeterministicModel: true,
      });

      const multiLinePaste = [
        'Linea 1: contexto del sistema',
        'Linea 2: requisito funcional A',
        'Linea 3: requisito funcional B',
        'Linea 4: restriccion de seguridad',
        'Linea 5: manejo de errores',
        'Linea 6: pruebas automaticas',
        'Linea 7: criterio de aceptacion',
      ].join('\r');

      const tuiRes = await runVirtualTuiSession({
        orchestrator,
        initialProject: proj,
        steps: [
          // Enter Architect chat view
          { input: '/agents architect\r', waitMs: 200 },
          // Paste 7 lines wrapped in Bracketed Paste Mode WITHOUT pressing Enter yet
          {
            input: `${BRACKETED_PASTE_START}${multiLinePaste}${BRACKETED_PASTE_END}`,
            waitMs: 250,
          },
          // Type additional text after the badge and submit with Enter
          { input: ' — revisa esto\r', waitMs: 600 },
        ],
      });

      expect(tuiRes.ok).toBe(true);
      // Verify the OpenCode-style badge rendered in the TUI frames
      expect(tuiRes.allTextCombined).toContain('[Pasted ~7 lines]');

      // Verify a SINGLE PO message was sent containing all 7 expanded lines + suffix
      const archMessages = db
        .listMessages(proj.id, 'architect')
        .filter((m) => m.fromRole === 'product_owner' && m.toRole === 'architect');
      expect(archMessages.length).toBe(1);
      expect(archMessages[0].content).toContain('Linea 1: contexto del sistema');
      expect(archMessages[0].content).toContain(
        'Linea 7: criterio de aceptacion — revisa esto',
      );
      expect(archMessages[0].content.includes('\r')).toBe(false);
    }, 20000);

    it('10. deletes the entire [Pasted ~5 lines] badge atomically on a single Backspace in the real TUI', async () => {
      const wsDir = path.join(tmpDir, 'ws-paste-bs');
      const proj = runner.ensureProject({
        projectName: 'PasteBackspaceDemo',
        workspaceDir: wsDir,
        useDeterministicModel: true,
      });

      const fiveLines = ['uno', 'dos', 'tres', 'cuatro', 'cinco'].join('\r');

      const tuiRes = await runVirtualTuiSession({
        orchestrator,
        initialProject: proj,
        steps: [
          { input: '/agents architect\r', waitMs: 200 },
          {
            input: `Prefijo: ${BRACKETED_PASTE_START}${fiveLines}${BRACKETED_PASTE_END}`,
            waitMs: 200,
          },
          // Single Backspace (\x7f) deletes the whole `[Pasted ~5 lines]` badge
          { input: '\x7f', waitMs: 150 },
          { input: 'solo texto limpio\r', waitMs: 600 },
        ],
      });

      expect(tuiRes.ok).toBe(true);
      expect(tuiRes.allTextCombined).toContain('[Pasted ~5 lines]');

      const archMessages = db
        .listMessages(proj.id, 'architect')
        .filter((m) => m.fromRole === 'product_owner' && m.toRole === 'architect');
      expect(archMessages.length).toBe(1);
      expect(archMessages[0].content).toBe('Prefijo: solo texto limpio');
    }, 20000);
  });
});
