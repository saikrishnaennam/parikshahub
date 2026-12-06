import * as Minio from 'minio';

export const BUCKETS = {
  PHOTOS: 'candidate-photos',
  ADMIT_CARDS: 'admit-cards',
  OMR_SHEETS: 'omr-sheets',
} as const;

export function createMinioClient(): Minio.Client {
  return new Minio.Client({
    endPoint: process.env.MINIO_ENDPOINT ?? 'localhost',
    port: Number(process.env.MINIO_PORT ?? 9000),
    useSSL: false,
    accessKey: process.env.MINIO_ACCESS_KEY ?? 'pariksha_minio',
    secretKey: process.env.MINIO_SECRET_KEY ?? 'pariksha_minio_secret',
  });
}

export async function ensureBuckets(client: Minio.Client): Promise<void> {
  for (const bucket of Object.values(BUCKETS)) {
    const exists = await client.bucketExists(bucket);
    if (!exists) {
      await client.makeBucket(bucket);
    }
  }
}
