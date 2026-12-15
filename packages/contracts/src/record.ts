import { z } from 'zod';

/**
 * One row of an upload.
 *
 * The fields are what the enrichment provider can use, and nothing else. An
 * email is what it matches on, so it is required; a name and a company domain
 * improve that match when a client has them, so they are optional. Anything a
 * client ships beyond these is dropped rather than rejected - a spreadsheet
 * with an extra "notes" column is a normal thing to receive, and refusing it
 * would be refusing the work.
 *
 * The same schema validates a CSV row and a JSON object, which is why
 * everything here is string-shaped: a CSV has no types, so a contract that
 * expected a number for one format and a string for the other would be two
 * contracts.
 */

/**
 * Optional free text.
 *
 * A CSV's empty cell arrives as `''`, and that means "not given", not
 * "invalid" - so it becomes `undefined` rather than an error or a stored empty
 * string. Without this, `a@b.test,,` would persist two fields whose value is
 * the empty string, and every later reader would have to treat `''` and
 * `undefined` as the same thing.
 */
const optionalText = (
  maxLength: number,
): z.ZodType<string | undefined, string | undefined> =>
  z
    .string()
    .trim()
    .max(maxLength, `must be at most ${String(maxLength)} characters`)
    .optional()
    .transform((value) => (value === '' ? undefined : value));

/** Enough to catch a mangled column, not an attempt at RFC 1035. */
const domainPattern =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export const uploadedRecordSchema = z.object({
  /**
   * Trimmed before it is checked, because a CSV cell is full of spaces that
   * nobody meant. 254 is the longest address an SMTP path may carry (RFC 5321),
   * checked first so an absurdly long value fails on its length rather than
   * dragging a 1MB string through a format check.
   *
   * Not lower-cased: the local part of an address is case-sensitive by
   * specification, however few providers act on it, and silently rewriting a
   * client's data is not this layer's business. Anything that wants a
   * normalised form - the enrichment cache's key, for one - can normalise for
   * itself.
   */
  email: z
    .string()
    .trim()
    .max(254, 'must be at most 254 characters')
    .pipe(z.email('must be an email address')),

  name: optionalText(200),

  /**
   * Lower-cased, unlike the email: DNS is case-insensitive, so `Example.com`
   * and `example.com` are the same domain and storing two spellings of one
   * thing buys nothing.
   */
  companyDomain: optionalText(253)
    .transform((value) => value?.toLowerCase())
    .refine(
      (value) => value === undefined || domainPattern.test(value),
      'must be a domain name, like example.com',
    ),
});

/** Inferred, never hand-written: the schema is the only definition. */
export type UploadedRecord = z.infer<typeof uploadedRecordSchema>;

/**
 * What the provider gives back for one record.
 *
 * Any JSON object, validated no further than that. The column it lands in is
 * `jsonb` and the design says the response is stored as received, so pinning a
 * field list here would be inventing a contract the provider has not agreed to
 * - and the first time it added a field, this schema would start silently
 * dropping it.
 *
 * What *is* enforced is that it is an object: not an array, not a bare string,
 * not null. The status surface reads named fields out of it, and a column that
 * might hold `42` makes every one of those reads a type check.
 *
 * A real integration against a named provider would replace this with that
 * provider's documented response schema, and should.
 *
 * The values are `z.json()` rather than `z.unknown()`, which matters past
 * documentation: the type goes straight into a `jsonb` column, and the client's
 * input type accepts JSON rather than anything at all. With `unknown` the only
 * way to store it is a cast - asserting at the one point where the claim is
 * actually checkable that the value really is JSON. Saying so in the schema
 * means the parse proves it instead.
 */
export const enrichmentDataSchema = z.record(z.string(), z.json());

export type EnrichmentData = z.infer<typeof enrichmentDataSchema>;
