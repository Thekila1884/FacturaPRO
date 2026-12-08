import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

const backupTables = [
    { name: 'facturapro_companies', order: 'id.asc' },
    { name: 'facturapro_memberships', order: 'empresa_id.asc,user_id.asc' },
    { name: 'facturapro_settings', order: 'empresa_id.asc,key.asc' },
    { name: 'facturapro_invoices', order: 'empresa_id.asc,id.asc' },
    { name: 'facturapro_invoice_sequences', order: 'empresa_id.asc' }
];
const backupPrefix = 'facturapro/backups/';
const backupRetentionDays = 30;

function getEncryptionKey(value = process.env.BACKUP_ENCRYPTION_KEY) {
    if (typeof value !== 'string') throw new Error('Configura BACKUP_ENCRYPTION_KEY como una clave base64 de 32 bytes.');
    const key = Buffer.from(value, 'base64');
    if (key.length !== 32 || key.toString('base64') !== value) {
        throw new Error('BACKUP_ENCRYPTION_KEY debe ser una clave base64 válida de exactamente 32 bytes.');
    }
    return key;
}

export function encryptBackupDocument(document, keyInput, nonce = randomBytes(12)) {
    const key = Buffer.isBuffer(keyInput) ? keyInput : getEncryptionKey(keyInput);
    if (key.length !== 32 || nonce.length !== 12) throw new Error('La clave o el nonce del respaldo no tienen el tamaño esperado.');
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const compressed = gzipSync(Buffer.from(JSON.stringify(document)), { level: 9 });
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
    return Buffer.concat([Buffer.from('FPRB1'), nonce, cipher.getAuthTag(), ciphertext]);
}

export function decryptBackupDocument(buffer, keyInput) {
    const key = Buffer.isBuffer(keyInput) ? keyInput : getEncryptionKey(keyInput);
    if (!Buffer.isBuffer(buffer) || buffer.length < 34 || buffer.subarray(0, 5).toString() !== 'FPRB1') {
        throw new Error('El archivo no tiene el formato de respaldo FacturaPro.');
    }
    if (key.length !== 32) throw new Error('La clave del respaldo debe tener 32 bytes.');
    const nonce = buffer.subarray(5, 17);
    const authTag = buffer.subarray(17, 33);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(authTag);
    const compressed = Buffer.concat([decipher.update(buffer.subarray(33)), decipher.final()]);
    const document = JSON.parse(gunzipSync(compressed).toString('utf8'));
    const requiredTables = [
        'facturapro_companies',
        'facturapro_memberships',
        'facturapro_settings',
        'facturapro_invoices'
    ];
    if (document?.format !== 'facturapro-backup-v1' ||
        !document.tables || typeof document.tables !== 'object' ||
        requiredTables.some(table => !Array.isArray(document.tables[table])) ||
        (document.tables.facturapro_invoice_sequences !== undefined &&
            !Array.isArray(document.tables.facturapro_invoice_sequences))) {
        throw new Error('El contenido descifrado no tiene las tablas requeridas para restaurar FacturaPro.');
    }
    return document;
}

async function fetchTableRows(table, order, supabaseUrl, serviceKey, fetchImpl) {
    const result = [];
    for (let offset = 0; ; offset += 1000) {
        const response = await fetchImpl(
            `${supabaseUrl}/rest/v1/${table}?select=*&order=${encodeURIComponent(order)}&limit=1000&offset=${offset}`,
            {
                headers: {
                    apikey: serviceKey,
                    Authorization: `Bearer ${serviceKey}`
                }
            }
        );
        if (!response.ok) {
            throw new Error(`No se pudo exportar ${table} para el respaldo (HTTP ${response.status}).`);
        }
        const rows = await response.json();
        if (!Array.isArray(rows)) throw new Error(`La exportación de ${table} devolvió un formato inválido.`);
        result.push(...rows);
        if (rows.length < 1000) return result;
    }
}

function createR2Client(environment = process.env) {
    const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME } = environment;
    if (![R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME].every(value =>
        typeof value === 'string' && value.trim()
    )) {
        throw new Error('Configura R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY y R2_BUCKET_NAME.');
    }
    return {
        bucket: R2_BUCKET_NAME,
        client: new S3Client({
            region: 'auto',
            endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
            credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY }
        })
    };
}

async function deleteExpiredBackups(client, bucket, cutoff, prefix = backupPrefix) {
    let continuationToken;
    do {
        const page = await client.send(new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken
        }));
        for (const object of page.Contents || []) {
            if (object.Key && object.LastModified && object.LastModified < cutoff) {
                await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: object.Key }));
            }
        }
        continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
}

export async function createDailyBackup({
    environment = process.env,
    fetchImpl = fetch,
    client,
    bucket,
    now = new Date()
} = {}) {
    const supabaseUrl = environment.SUPABASE_URL?.replace(/\/+$/, '');
    const serviceKey = environment.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !serviceKey) throw new Error('Configura SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY para respaldar los datos.');

    const encryptionKey = getEncryptionKey(environment.BACKUP_ENCRYPTION_KEY ?? '');
    const r2 = client && bucket ? { client, bucket } : createR2Client(environment);
    const tables = {};
    for (const { name, order } of backupTables) {
        tables[name] = await fetchTableRows(name, order, supabaseUrl, serviceKey, fetchImpl);
    }

    const date = now.toISOString().slice(0, 10);
    const key = `${backupPrefix}${date}.fprb`;
    const body = encryptBackupDocument({
        format: 'facturapro-backup-v1',
        createdAt: now.toISOString(),
        tables
    }, encryptionKey);
    await r2.client.send(new PutObjectCommand({
        Bucket: r2.bucket,
        Key: key,
        Body: body,
        ContentType: 'application/octet-stream',
        Metadata: {
            'backup-format': 'facturapro-backup-v1',
            'encryption': 'aes-256-gcm',
            'compression': 'gzip'
        }
    }));
    await deleteExpiredBackups(
        r2.client,
        r2.bucket,
        new Date(now.getTime() - backupRetentionDays * 24 * 60 * 60 * 1000)
    );
    return { key, bytes: body.length, tables: Object.fromEntries(
        Object.entries(tables).map(([table, rows]) => [table, rows.length])
    ) };
}
