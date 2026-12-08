import { batchPayloadHash, createBatchPayloadHasher } from './hash';

const csv = 'email,name\nada@example.test,Ada Lovelace\n';

describe('batchPayloadHash', () => {
  it('gives the same hash for the same bytes every time', () => {
    expect(batchPayloadHash(csv)).toBe(batchPayloadHash(csv));
  });

  it('produces the 64 hex characters the payload_hash column is sized for', () => {
    expect(batchPayloadHash(csv)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives a different hash for different bytes', () => {
    expect(batchPayloadHash(`${csv}bob@example.test,Bob\n`)).not.toBe(
      batchPayloadHash(csv),
    );
  });

  it('treats a file that differs only in line endings as a different upload', () => {
    // These parse to identical records, and they are still not the same
    // upload: the client changed the file. "Byte-identical" is the whole
    // definition, and hashing bytes is the only reading of it that needs no
    // opinion about CSV dialects.
    expect(batchPayloadHash(csv.replace(/\n/g, '\r\n'))).not.toBe(
      batchPayloadHash(csv),
    );
  });

  it('hashes bytes and text to the same value', () => {
    expect(batchPayloadHash(new TextEncoder().encode(csv))).toBe(
      batchPayloadHash(csv),
    );
  });
});

describe('createBatchPayloadHasher', () => {
  it('hashes a stream to what the whole file would hash to', () => {
    // The property the intake path needs: it hashes a 10MiB upload as the
    // chunks go past, and must land on the same value as hashing the file.
    const hasher = createBatchPayloadHasher();
    for (const chunk of [
      'email,name\n',
      'ada@example.test,',
      'Ada Lovelace\n',
    ]) {
      hasher.update(chunk);
    }

    expect(hasher.digest()).toBe(batchPayloadHash(csv));
  });

  it('does not depend on where the chunk boundaries fall', () => {
    const inOnePiece = createBatchPayloadHasher();
    inOnePiece.update(csv);

    const byCharacter = createBatchPayloadHasher();
    for (const character of csv) {
      byCharacter.update(character);
    }

    expect(byCharacter.digest()).toBe(inOnePiece.digest());
  });
});
