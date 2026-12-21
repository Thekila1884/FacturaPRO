import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLocalStore } from './localStore.mjs';

test('el almacén local guarda espejo, cola y estado', () => {
  const dir = mkdtempSync(join(tmpdir(), 'facturapro-store-'));
  const store = createLocalStore(join(dir, 'test.db'));
  try {
    store.upsertRows('empresa-1', 'clients', [{ id: 'c1', name: 'Cliente Uno' }, { id: 'c2', name: 'Cliente Dos' }]);
    store.upsertRows('empresa-1', 'clients', [{ id: 'c1', name: 'Cliente Uno editado' }]);
    const clients = store.readRows('empresa-1', 'clients');
    assert.equal(clients.length, 2);
    assert.equal(clients.find((client) => client.id === 'c1').name, 'Cliente Uno editado');
    assert.deepEqual(store.readRows('empresa-2', 'clients'), []);

    const first = store.enqueue({ empresaId: 'empresa-1', tableName: 'invoices', method: 'POST', path: '/api/invoices', payload: { id: 'f1' } });
    const second = store.enqueue({ empresaId: 'empresa-1', tableName: 'clients', method: 'POST', path: '/api/clients', payload: { id: 'c3' } });
    assert.equal(store.pendingCount(), 2);
    assert.equal(store.pending('empresa-1').length, 2);
    assert.equal(store.pending('empresa-1')[0].payload.id, 'f1');
    store.markSynced(first);
    store.markFailed(second, 'sin red');
    assert.equal(store.pendingCount(), 0);

    store.setState('lastSync', '2026-12-20T10:00:00Z');
    assert.equal(store.getState('lastSync'), '2026-12-20T10:00:00Z');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
