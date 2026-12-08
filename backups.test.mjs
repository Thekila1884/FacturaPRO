import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { createDailyBackup, encryptBackupDocument } from './backups.mjs';

function decryptBackup(buffer, key) {
    assert.equal(buffer.subarray(0, 5).toString(), 'FPRB1');
    const nonce = buffer.subarray(5, 17);
    const tag = buffer.subarray(17, 33);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    const compressed = Buffer.concat([decipher.update(buffer.subarray(33)), decipher.final()]);
    return JSON.parse(gunzipSync(compressed).toString());
}

test('backup encryption compresses content and rejects modified ciphertext', () => {
    const key = Buffer.alloc(32, 7);
    const backup = encryptBackupDocument({ invoices: [{ number: 'FAC-1' }] }, key, Buffer.alloc(12, 3));

    assert.deepEqual(decryptBackup(backup, key), { invoices: [{ number: 'FAC-1' }] });
    const tampered = Buffer.from(backup);
    tampered[tampered.length - 1] ^= 1;
    assert.throws(() => decryptBackup(tampered, key));
});

test('daily backup exports tenant data, uploads encrypted payload, and deletes expired R2 objects', async () => {
    const uploaded = [];
    const deleted = [];
    const now = new Date('2026-11-23T06:00:00.000Z');
    const keyBytes = Buffer.alloc(32, 9);
    const environment = {
        SUPABASE_URL: 'https://supabase.example.test/',
        SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
        BACKUP_ENCRYPTION_KEY: keyBytes.toString('base64')
    };
    const client = {
        async send(command) {
            if (command.constructor.name === 'PutObjectCommand') {
                uploaded.push(command.input);
                return {};
            }
            if (command.constructor.name === 'ListObjectsV2Command') {
                return {
                    Contents: [
                        { Key: 'facturapro/backups/expired.fprb', LastModified: new Date('2026-10-01T00:00:00.000Z') },
                        { Key: 'facturapro/backups/recent.fprb', LastModified: new Date('2026-11-20T00:00:00.000Z') }
                    ]
                };
            }
            if (command.constructor.name === 'DeleteObjectCommand') {
                deleted.push(command.input.Key);
                return {};
            }
            throw new Error(`Unexpected R2 command: ${command.constructor.name}`);
        }
    };
    const exportedTables = [];
    const exportedOrders = [];
    const result = await createDailyBackup({
        environment,
        client,
        bucket: 'facturapro-test',
        now,
        fetchImpl: async url => {
            const table = new URL(url).pathname.split('/').pop();
            exportedTables.push(table);
            exportedOrders.push(new URL(url).searchParams.get('order'));
            return new Response(JSON.stringify([{ empresa_id: 'company-1' }]), { status: 200 });
        }
    });

    assert.deepEqual(exportedTables, [
        'facturapro_companies',
        'facturapro_memberships',
        'facturapro_settings',
        'facturapro_invoices'
    ]);
    assert.deepEqual(exportedOrders, [
        'id.asc',
        'empresa_id.asc,user_id.asc',
        'empresa_id.asc,key.asc',
        'empresa_id.asc,id.asc'
    ]);
    assert.deepEqual(result, {
        key: 'facturapro/backups/2026-11-23.fprb',
        bytes: uploaded[0].Body.length,
        tables: {
            facturapro_companies: 1,
            facturapro_memberships: 1,
            facturapro_settings: 1,
            facturapro_invoices: 1
        }
    });
    assert.equal(uploaded[0].Bucket, 'facturapro-test');
    assert.equal(uploaded[0].ContentType, 'application/octet-stream');
    assert.equal(uploaded[0].Metadata.encryption, 'aes-256-gcm');
    const document = decryptBackup(uploaded[0].Body, keyBytes);
    assert.equal(document.format, 'facturapro-backup-v1');
    assert.deepEqual(document.tables.facturapro_invoices, [{ empresa_id: 'company-1' }]);
    assert.deepEqual(deleted, ['facturapro/backups/expired.fprb']);
});
