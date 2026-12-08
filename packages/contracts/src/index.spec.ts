import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as contracts from './index';

/**
 * The package's main entry point has to stay browser-safe.
 *
 * `hash.ts` imports `node:crypto`. This package compiles to CommonJS, so a
 * re-export of it from `index.ts` becomes an unconditional
 * `require("./hash")` in `dist/index.js` - and a `require` is not something a
 * bundler can tree-shake away by noticing that only `recordStatusSchema` was
 * asked for. The whole module graph comes along, and a Next.js client
 * component importing anything at all from this package fails to resolve a
 * Node built-in.
 *
 * Nothing in the type system says so, which is why it is asserted here. A
 * comment saying "server-side only" is advice; this is the thing that fails.
 */
describe('the main entry point', () => {
  const source = readFileSync(join(__dirname, 'index.ts'), 'utf8');

  it('does not re-export the modules that reach for a Node built-in', () => {
    const reExports = [...source.matchAll(/^export .*from '(\.\/[\w-]+)';$/gm)]
      .map((match) => match[1])
      .filter((specifier) => specifier !== undefined);

    // Reachable as `@conveyor/contracts/hash`, deliberately not from here.
    expect(reExports).not.toContain('./hash');
    // The assertion above is only meaningful if the pattern matches at all.
    expect(reExports).toContain('./record');
  });

  it('exports no value whose module imports node:crypto', () => {
    const exported = Object.keys(contracts);

    expect(exported).not.toContain('batchPayloadHash');
    expect(exported).not.toContain('createBatchPayloadHasher');
    // Again: meaningless unless the barrel is really being inspected.
    expect(exported).toContain('uploadedRecordSchema');
  });
});
