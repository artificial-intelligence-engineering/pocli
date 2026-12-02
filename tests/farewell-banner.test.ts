import { describe, it, expect } from 'vitest';
import {
  ASCII_LOGO,
  formatTuiFarewellBanner,
} from '../src/tui/CommandCenterApp.js';

describe('TUI Exit Farewell Banner', () => {
  it('renders the full POCLI ASCII logo followed by a single plain POCLI version line', () => {
    const output = formatTuiFarewellBanner('1.1.0');
    for (const line of ASCII_LOGO) {
      expect(output).toContain(line);
    }
    const nonEmptyLines = output
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
    expect(nonEmptyLines.length).toBe(ASCII_LOGO.length + 1);
    expect(nonEmptyLines[nonEmptyLines.length - 1]).toBe('POCLI v1.1.0');
  });

  it('applies optional colorizer only to the logo lines and keeps the version line plain', () => {
    const output = formatTuiFarewellBanner('1.1.0', (l) => `<C>${l}</C>`);
    expect(output).toContain(`<C>${ASCII_LOGO[0]}</C>`);
    expect(output).toContain('\nPOCLI v1.1.0\n');
    expect(output).not.toContain('<C>POCLI v1.1.0</C>');
  });
});
