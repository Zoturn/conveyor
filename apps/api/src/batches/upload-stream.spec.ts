import { detectFormat } from './upload-stream';

/**
 * Format detection has branches the end-to-end suite cannot reach cheaply: it
 * sends a filename every time, because a real client does. These are the cases
 * a client that does not gets.
 */
describe('detectFormat', () => {
  it.each([
    ['records.csv', 'text/csv'],
    ['RECORDS.CSV', 'application/octet-stream'],
    ['export.2026.csv', 'text/plain'],
  ])('reads %s as csv from its extension', (filename, mimeType) => {
    expect(detectFormat(filename, mimeType)).toBe('csv');
  });

  it.each([
    ['records.json', 'application/json'],
    ['RECORDS.JSON', 'application/octet-stream'],
  ])('reads %s as json from its extension', (filename, mimeType) => {
    expect(detectFormat(filename, mimeType)).toBe('json');
  });

  // The extension leads, because browsers and curl disagree about CSV's media
  // type while `.csv` does not.
  it('prefers the extension over a contradicting media type', () => {
    expect(detectFormat('records.csv', 'application/json')).toBe('csv');
    expect(detectFormat('records.json', 'text/csv')).toBe('json');
  });

  it.each(['text/csv', 'application/csv', 'text/plain'])(
    'falls back to %s when there is no filename',
    (mimeType) => {
      expect(detectFormat(undefined, mimeType)).toBe('csv');
    },
  );

  it.each(['application/json', 'text/json'])(
    'falls back to %s when there is no filename',
    (mimeType) => {
      expect(detectFormat(undefined, mimeType)).toBe('json');
    },
  );

  // A media type arrives with parameters often enough that ignoring them would
  // reject a correct upload.
  it('ignores media type parameters', () => {
    expect(detectFormat(undefined, 'text/csv; charset=utf-8')).toBe('csv');
    expect(detectFormat(undefined, 'APPLICATION/JSON')).toBe('json');
  });

  it.each([
    ['records.txt', 'text/markdown'],
    ['records.xlsx', 'application/vnd.ms-excel'],
    [undefined, 'application/pdf'],
    ['', ''],
  ])('refuses %s / %s', (filename, mimeType) => {
    expect(detectFormat(filename, mimeType)).toBeUndefined();
  });
});
