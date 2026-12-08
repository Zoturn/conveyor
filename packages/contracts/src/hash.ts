import { createHash } from 'node:crypto';

/**
 * The payload hash: what makes "the same upload" a decidable question.
 *
 * A client's `Idempotency-Key` says *which submission* this is. It cannot say
 * whether the bytes are the same ones, and that is the difference between a
 * retry to answer with the original batch and a reused key to refuse with 409.
 * The hash answers it.
 *
 * Over the raw bytes, deliberately - not over the parsed records. Two files
 * that differ only in line endings or column order parse to the same records
 * and are *not* the same upload: the client changed the file. "Byte-identical"
 * in the spec means exactly that, and hashing the bytes is the only reading of
 * it that needs no opinion about CSV dialects.
 *
 * SHA-256 because the question is "are these the same bytes", not "did an
 * adversary craft a collision" - but a hash where a collision is cheap (MD5,
 * CRC32) would make one client's upload able to masquerade as another's, so a
 * cryptographic digest costs nothing here and removes the question.
 *
 * Note: this module reaches for `node:crypto`, so it belongs to the server
 * side of this package. A browser consumer wants the schemas and types, not
 * this.
 */

/** 64 hex characters, which is what `batches.payload_hash` is sized for. */
export type PayloadHash = string;

/**
 * Hash an upload that is already in memory.
 *
 * Fine for a test or a small file. The API streams uploads, so it uses the
 * incremental form below rather than buffering 10MiB to call this.
 */
export function batchPayloadHash(bytes: Uint8Array | string): PayloadHash {
  const hasher = createBatchPayloadHasher();
  hasher.update(bytes);

  return hasher.digest();
}

export interface BatchPayloadHasher {
  update: (chunk: Uint8Array | string) => void;
  digest: () => PayloadHash;
}

/**
 * Hash an upload as it arrives.
 *
 * The intake path parses the file as a stream and must not hold it in memory
 * to hash it afterwards, so the bytes are fed through here on their way past.
 * Wrapped rather than handing out a raw `Hash`, so that the digest encoding -
 * hex, lower case, 64 characters - is decided in one place and matches the
 * column that stores it.
 */
export function createBatchPayloadHasher(): BatchPayloadHasher {
  const hash = createHash('sha256');

  return {
    update: (chunk): void => {
      hash.update(chunk);
    },
    digest: (): PayloadHash => hash.digest('hex'),
  };
}
