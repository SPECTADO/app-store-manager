import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { bucketUrl, createS3Client, encodeKeyPath, parseListPage, S3Error, signRequest } from './s3';
import { fakeS3 } from '@/test/fake-s3';

// AWS "Signature Calculations for the Authorization Header" examples (s3 API reference, sig-v4-header-based-auth).
const AWS = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  now: Date.UTC(2013, 4, 24),
};
const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('signRequest (SigV4)', () => {
  it('matches the AWS GET Object example', () => {
    const h = signRequest({
      ...AWS,
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      headers: { range: 'bytes=0-9' },
      payloadSha256: EMPTY,
    });
    expect(h.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
    expect(h).not.toHaveProperty('host');
  });

  it('matches the AWS PUT Object example (body hash, extra signed headers, $ in the key)', () => {
    const h = signRequest({
      ...AWS,
      method: 'PUT',
      url: new URL('https://examplebucket.s3.amazonaws.com/test%24file.text'),
      headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
      payloadSha256: createHash('sha256').update('Welcome to Amazon S3.').digest('hex'),
    });
    expect(h.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, ' +
        'Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
    );
    expect(encodeKeyPath('test$file.text')).toBe('test%24file.text');
  });

  it('matches the AWS GET Bucket (list objects) example', () => {
    const h = signRequest({
      ...AWS,
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J'),
      payloadSha256: EMPTY,
    });
    expect(h.authorization).toMatch(/Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7$/);
  });
});

describe('bucketUrl', () => {
  it('defaults to AWS virtual-hosted style and supports path style for S3-compatible services', () => {
    expect(bucketUrl({ endpoint: '', region: 'eu-central-1', bucket: 'b', forcePathStyle: false })).toBe(
      'https://b.s3.eu-central-1.amazonaws.com',
    );
    expect(bucketUrl({ endpoint: 'http://localhost:9000/', region: 'us-east-1', bucket: 'b', forcePathStyle: true })).toBe(
      'http://localhost:9000/b',
    );
    expect(() => bucketUrl({ endpoint: 'ftp://x', region: 'r', bucket: 'b', forcePathStyle: true })).toThrow(S3Error);
  });
});

describe('parseListPage', () => {
  it('reads keys, sizes, dates and the continuation token, decoding entities', () => {
    const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated>
      <Contents><Key>p/a&amp;b.smbak</Key><LastModified>2026-10-11T03:00:01.000Z</LastModified><Size>42</Size></Contents>
      <NextContinuationToken>tok/1=</NextContinuationToken></ListBucketResult>`;
    expect(parseListPage(xml)).toEqual({
      objects: [{ key: 'p/a&b.smbak', size: 42, lastModified: Date.parse('2026-10-11T03:00:01.000Z') }],
      next: 'tok/1=',
    });
  });
});

describe('createS3Client against a fake S3', () => {
  it('puts, lists (paged), gets and deletes; maps S3 errors to S3Error with code', async () => {
    const s3 = fakeS3({ pageSize: 1 });
    const client = createS3Client(
      { endpoint: 'http://minio.local:9000', region: 'us-east-1', bucket: 'bk', forcePathStyle: true, accessKeyId: 'k', secretAccessKey: 's' },
      { fetch: s3.fetch },
    );
    await client.put('pre/one two.smbak', Buffer.from('1'));
    await client.put('pre/b.smbak', Buffer.from('22'));
    await client.put('other/c', Buffer.from('3'));
    expect((await client.list('pre/')).map((o) => [o.key, o.size])).toEqual([
      ['pre/b.smbak', 2],
      ['pre/one two.smbak', 1],
    ]);
    expect((await client.get('pre/one two.smbak')).toString()).toBe('1');
    await client.delete('pre/b.smbak');
    expect([...s3.objects.keys()].sort()).toEqual(['other/c', 'pre/one two.smbak']);
    const err = await client.get('missing').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(S3Error);
    expect((err as S3Error).code).toBe('NoSuchKey');
    expect(s3.requests.every((r) => r.authorization.startsWith('AWS4-HMAC-SHA256 Credential=k/'))).toBe(true);
  });
});
