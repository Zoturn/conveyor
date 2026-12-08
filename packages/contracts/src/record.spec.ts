import { uploadedRecordSchema } from './record';

/**
 * A row as a CSV parser would hand it over: every value a string, empty cells
 * as empty strings.
 */
const csvRow = {
  email: 'ada@example.test',
  name: 'Ada Lovelace',
  companyDomain: 'example.test',
};

/** The reasons a row is rejected, as the API will report them. */
const issuesOf = (row: unknown): string[] => {
  const result = uploadedRecordSchema.safeParse(row);
  if (result.success) {
    throw new Error(
      'The row was accepted; this test expected it to be rejected.',
    );
  }

  return result.error.issues.map(
    (issue) => `${issue.path.join('.')}: ${issue.message}`,
  );
};

describe('uploadedRecordSchema', () => {
  describe('rows it accepts', () => {
    it('accepts a complete row', () => {
      expect(uploadedRecordSchema.parse(csvRow)).toEqual(csvRow);
    });

    it('accepts a row carrying only an email', () => {
      const parsed = uploadedRecordSchema.parse({ email: csvRow.email });

      expect(parsed.email).toBe(csvRow.email);
      expect(parsed.name).toBeUndefined();
      expect(parsed.companyDomain).toBeUndefined();
    });

    it('reads an empty cell as absent rather than as an empty string', () => {
      // What a CSV row of `ada@example.test,,` actually parses to. Storing ''
      // here would leave every later reader treating '' and undefined alike.
      const parsed = uploadedRecordSchema.parse({
        email: csvRow.email,
        name: '',
        companyDomain: '   ',
      });

      expect(parsed.name).toBeUndefined();
      expect(parsed.companyDomain).toBeUndefined();
    });

    it('trims the whitespace a spreadsheet leaves behind', () => {
      const parsed = uploadedRecordSchema.parse({
        email: '  ada@example.test  ',
        name: ' Ada Lovelace ',
      });

      expect(parsed.email).toBe('ada@example.test');
      expect(parsed.name).toBe('Ada Lovelace');
    });

    it('keeps the case of an email, because its local part is case-sensitive', () => {
      const parsed = uploadedRecordSchema.parse({ email: 'Ada@Example.test' });

      expect(parsed.email).toBe('Ada@Example.test');
    });

    it('lower-cases a company domain, because DNS is not case-sensitive', () => {
      const parsed = uploadedRecordSchema.parse({
        email: csvRow.email,
        companyDomain: 'Example.TEST',
      });

      expect(parsed.companyDomain).toBe('example.test');
    });

    it('drops a column it does not know, rather than refusing the row', () => {
      // A client's spreadsheet having a `notes` column is normal; rejecting the
      // upload over it would be refusing the work.
      const parsed = uploadedRecordSchema.parse({
        ...csvRow,
        notes: 'called them on Tuesday',
      });

      expect(parsed).not.toHaveProperty('notes');
      expect(parsed).toEqual(csvRow);
    });
  });

  describe('rows it rejects, and why', () => {
    it('rejects a row with no email', () => {
      expect(issuesOf({ name: 'Ada Lovelace' })).toContainEqual(
        expect.stringContaining('email'),
      );
    });

    it('rejects an email that is not an address', () => {
      expect(issuesOf({ email: 'ada-at-example' })).toContainEqual(
        'email: must be an email address',
      );
    });

    it('rejects an empty email, which an empty cell would produce', () => {
      expect(issuesOf({ email: '   ' })).toContainEqual(
        'email: must be an email address',
      );
    });

    it('rejects an email too long for SMTP to carry', () => {
      const tooLong = `${'a'.repeat(250)}@example.test`;

      // Length first, so an absurd value fails on its size rather than being
      // dragged through a format check.
      expect(issuesOf({ email: tooLong })).toContainEqual(
        'email: must be at most 254 characters',
      );
    });

    it('rejects an email that is not a string, which JSON can produce', () => {
      // A CSV cannot do this; a JSON upload can, which is why the contract is
      // string-shaped for both formats.
      expect(issuesOf({ email: 42 })).toContainEqual(
        expect.stringContaining('email'),
      );
    });

    it('rejects a name longer than the column holds', () => {
      expect(
        issuesOf({ email: csvRow.email, name: 'a'.repeat(201) }),
      ).toContainEqual('name: must be at most 200 characters');
    });

    it('rejects a company domain that is not a domain', () => {
      expect(
        issuesOf({ email: csvRow.email, companyDomain: 'not a domain' }),
      ).toContainEqual(
        'companyDomain: must be a domain name, like example.com',
      );
    });

    it('rejects a bare hostname with no dot in it', () => {
      expect(
        issuesOf({ email: csvRow.email, companyDomain: 'localhost' }),
      ).toContainEqual(
        'companyDomain: must be a domain name, like example.com',
      );
    });

    it('reports every reason a row failed, not only the first', () => {
      const issues = issuesOf({ email: 'nope', companyDomain: 'also nope' });

      expect(issues).toContainEqual('email: must be an email address');
      expect(issues).toContainEqual(
        'companyDomain: must be a domain name, like example.com',
      );
    });
  });
});
