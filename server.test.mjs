import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { scrypt as scryptCallback } from 'node:crypto';
import { readFile } from 'node:fs/promises';

let supabaseMock;
let vercelServer;
let applicationServer;
let vercelHandler;
let applicationHandler;
let baseUrl;
let missingInvoiceSequenceRpc = false;
let cookie = '';
let lastSetCookieHeader = '';
const tables = {
    facturapro_admin: [],
    facturapro_companies: [],
    facturapro_memberships: [],
    facturapro_settings: [],
    facturapro_invoices: [],
    facturapro_invoice_sequences: [],
    facturapro_sessions: []
};
const loginAttempts = new Map();
const invoiceSequences = new Map();
const authUsers = new Map();
const accessTokenUserIds = new Map();
const scrypt = promisify(scryptCallback);

function getPanamaDate(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Panama',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

function addDays(date, days) {
    const value = new Date(`${date}T00:00:00Z`);
    value.setUTCDate(value.getUTCDate() + days);
    return value.toISOString().slice(0, 10);
}

function sendJson(response, status, data) {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(data));
}

async function readBody(request) {
    let text = '';
    for await (const chunk of request) text += chunk;
    return text ? JSON.parse(text) : null;
}

function rowMatches(row, url) {
    return [...url.searchParams.entries()].every(([key, filter]) => {
        if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(key)) return true;
        if (filter.startsWith('eq.')) return String(row[key]) === filter.slice(3);
        if (filter.startsWith('lt.')) return String(row[key]) < filter.slice(3);
        if (filter.startsWith('like.')) return String(row[key]).startsWith(filter.slice(5).replace(/[%*]$/, ''));
        return false;
    });
}

function projectRow(row, select) {
    if (!select || select === '*') return row;
    return Object.fromEntries(select.split(',').map(key => [key, row[key]]));
}

function startSupabaseMock() {
    supabaseMock = createHttpServer(async (request, response) => {
        try {
            const url = new URL(request.url, 'http://localhost');
            if (url.pathname.startsWith('/auth/v1/')) {
                assert.ok(['test-service-role-key', 'test-anon-key'].includes(request.headers.apikey));
                const endpoint = url.pathname.slice('/auth/v1/'.length);
                if (request.method === 'POST' && endpoint === 'admin/users') {
                    const body = await readBody(request);
                    if (authUsers.has(body.email.toLowerCase())) {
                        return sendJson(response, 422, { msg: 'User already registered' });
                    }
                    const user = {
                        id: `${String(authUsers.size + 1).padStart(8, '0')}-0000-4000-8000-000000000001`,
                        email: body.email.toLowerCase()
                    };
                    authUsers.set(user.email, { user, password: body.password });
                    return sendJson(response, 200, user);
                }
                if (request.method === 'POST' && endpoint === 'invite') {
                    const body = await readBody(request);
                    if (authUsers.has(body.email.toLowerCase())) {
                        return sendJson(response, 422, { msg: 'User already registered' });
                    }
                    const user = {
                        id: `${String(authUsers.size + 1).padStart(8, '0')}-0000-4000-8000-000000000001`,
                        email: body.email.toLowerCase()
                    };
                    authUsers.set(user.email, { user, password: '' });
                    return sendJson(response, 200, user);
                }
                if (request.method === 'POST' && endpoint === 'token') {
                    const body = await readBody(request);
                    const record = authUsers.get(body.email.toLowerCase());
                    if (!record || record.password !== body.password) {
                        return sendJson(response, 400, { msg: 'Invalid login credentials' });
                    }
                    const accessToken = `test-access-${record.user.id}`;
                    accessTokenUserIds.set(accessToken, record.user.id);
                    return sendJson(response, 200, {
                        access_token: accessToken,
                        refresh_token: `test-refresh-${record.user.id}`,
                        expires_in: 3600,
                        user: record.user
                    });
                }
                if (request.method === 'GET' && endpoint === 'user') {
                    const userId = accessTokenUserIds.get(request.headers.authorization?.replace('Bearer ', ''));
                    const user = [...authUsers.values()].find(entry => entry.user.id === userId)?.user;
                    return user ? sendJson(response, 200, user) : sendJson(response, 401, { msg: 'Invalid token' });
                }
                if (request.method === 'PUT' && endpoint === 'user') {
                    const userId = accessTokenUserIds.get(request.headers.authorization?.replace('Bearer ', ''));
                    const entry = [...authUsers.values()].find(value => value.user.id === userId);
                    if (!entry) return sendJson(response, 401, { msg: 'Invalid token' });
                    const body = await readBody(request);
                    entry.password = body.password;
                    return sendJson(response, 200, entry.user);
                }
                if (request.method === 'POST' && endpoint === 'logout') return sendJson(response, 200, {});
                if (request.method === 'DELETE' && /^admin\/users\/.+/.test(endpoint)) {
                    const userId = endpoint.split('/').pop();
                    const entry = [...authUsers.entries()].find(([, value]) => value.user.id === userId);
                    if (entry) authUsers.delete(entry[0]);
                    return sendJson(response, 200, {});
                }
                return sendJson(response, 404, { msg: 'Unknown auth endpoint' });
            }
            const isServiceRole = request.headers.apikey === 'test-service-role-key';
            const accessToken = request.headers.authorization?.replace('Bearer ', '');
            const authUserId = accessTokenUserIds.get(accessToken);
            assert.ok(isServiceRole || (
                request.headers.apikey === 'test-anon-key' && authUserId
            ));
            if (url.pathname.startsWith('/rest/v1/rpc/')) {
                const procedure = url.pathname.split('/').pop();
                const body = await readBody(request);
                const attempt = loginAttempts.get(body.p_attempt_key);
                if (procedure === 'facturapro_login_is_blocked') {
                    return sendJson(response, 200, Boolean(attempt?.blockedUntil > Date.now()));
                }
                if (procedure === 'facturapro_login_failure') {
                    const next = attempt || { failures: 0, windowStartedAt: Date.now() };
                    if (Date.now() - next.windowStartedAt >= 15 * 60 * 1000) {
                        next.failures = 0;
                        next.windowStartedAt = Date.now();
                    }
                    next.failures++;
                    if (next.failures >= 5) next.blockedUntil = Date.now() + 15 * 60 * 1000;
                    loginAttempts.set(body.p_attempt_key, next);
                    return sendJson(response, 200, null);
                }
                if (procedure === 'facturapro_login_success') {
                    loginAttempts.delete(body.p_attempt_key);
                    return sendJson(response, 200, null);
                }
                if (procedure === 'facturapro_next_contract_invoice_number') {
                    if (missingInvoiceSequenceRpc) {
                        return sendJson(response, 404, {
                            code: 'PGRST202',
                            message: 'Function not found in schema cache'
                        });
                    }
                    const companyId = body.p_empresa_id;
                    const lastStored = invoiceSequences.get(companyId) || 0;
                    const highestExisting = tables.facturapro_invoices
                        .filter(row => row.empresa_id === companyId)
                        .reduce((highest, row) => {
                            const match = String(row.number || '').match(/^C-FAC-(\d+)-/i);
                            return match ? Math.max(highest, Number(match[1])) : highest;
                        }, 0);
                    const next = Math.max(lastStored + 1, highestExisting + 1, 1);
                    invoiceSequences.set(companyId, next);
                    return sendJson(response, 200, next);
                }
                return sendJson(response, 404, { message: 'Unknown RPC' });
            }
            const table = url.pathname.split('/').pop();
            const rows = tables[table];
            if (!rows) return sendJson(response, 404, { message: 'Unknown table' });
            let matching = rows.filter(row => rowMatches(row, url));
            if (!isServiceRole) {
                if (table === 'facturapro_memberships') {
                    const ownMembership = tables.facturapro_memberships.find(row => row.user_id === authUserId);
                    matching = matching.filter(row => row.user_id === authUserId ||
                        (['owner', 'admin'].includes(ownMembership?.role) &&
                            row.empresa_id === ownMembership.empresa_id));
                } else if (['facturapro_companies', 'facturapro_settings', 'facturapro_invoices'].includes(table)) {
                    const companyIds = tables.facturapro_memberships
                        .filter(row => row.user_id === authUserId)
                        .map(row => row.empresa_id);
                    matching = matching.filter(row => companyIds.includes(row.empresa_id || row.id));
                }
            }

            if (request.method === 'GET') {
                if (url.searchParams.has('order')) {
                    matching.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
                }
                const offset = Number(url.searchParams.get('offset') || 0);
                const limit = Number(url.searchParams.get('limit') || 1000);
                return sendJson(response, 200, matching.slice(offset, offset + limit)
                    .map(row => projectRow(row, url.searchParams.get('select'))));
            }

            if (request.method === 'POST') {
                const body = await readBody(request);
                const inputRows = Array.isArray(body) ? body : [body];
                const insertedRows = [];
                for (const input of inputRows) {
                    if (!isServiceRole && ['facturapro_settings', 'facturapro_invoices'].includes(table) &&
                        !tables.facturapro_memberships.some(row =>
                            row.user_id === authUserId && row.empresa_id === input.empresa_id
                        )) {
                        return sendJson(response, 403, { message: 'row-level security violation' });
                    }
                    const conflictKey = table === 'facturapro_admin' ? ['id']
                        : table === 'facturapro_settings' ? ['empresa_id', 'key']
                        : table === 'facturapro_invoices' ? ['empresa_id', 'id']
                            : table === 'facturapro_memberships' ? ['user_id', 'empresa_id']
                                : table === 'facturapro_sessions' ? ['token_hash'] : ['id'];
                    const index = rows.findIndex(row =>
                        conflictKey.every(key => row[key] === input[key])
                    );
                    if (index >= 0) {
                        if (request.headers.prefer?.includes('ignore-duplicates')) continue;
                        if (request.headers.prefer?.includes('merge-duplicates')) rows[index] = { ...rows[index], ...input };
                        else return sendJson(response, 409, { message: 'duplicate key' });
                    } else {
                        rows.push(input);
                        insertedRows.push(input);
                    }
                }
                response.writeHead(201, { 'Content-Type': 'application/json' });
                const returnedRows = request.headers.prefer?.includes('ignore-duplicates')
                    ? insertedRows
                    : inputRows;
                return response.end(request.headers.prefer?.includes('return=minimal') ? '' : JSON.stringify(returnedRows));
            }

            if (request.method === 'PATCH') {
                const body = await readBody(request);
                matching.forEach(row => Object.assign(row, body));
                return sendJson(response, 200, matching);
            }

            if (request.method === 'DELETE') {
                const deleted = [...matching];
                tables[table] = rows.filter(row => !matching.includes(row));
                return sendJson(response, 200, deleted.map(row => projectRow(row, url.searchParams.get('select'))));
            }
            return sendJson(response, 405, { message: 'Unsupported method' });
        } catch (error) {
            sendJson(response, 500, { message: error.message });
        }
    });
    return new Promise(resolve => {
        supabaseMock.listen(0, '127.0.0.1', () => resolve(supabaseMock.address().port));
    });
}

async function api(path, { method = 'GET', body, expected = 200, headers = {} } = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...(cookie ? { Cookie: cookie } : {}),
            ...headers
        },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    const setCookies = response.headers.getSetCookie?.() ||
        (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
    if (setCookies.length) {
        lastSetCookieHeader = setCookies.join(', ');
        cookie = setCookies.map(value => value.split(';')[0]).join('; ');
    }
    const result = await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(result)}`);
    return result;
}

before(async () => {
    const supabasePort = await startSupabaseMock();
    process.env.HOST = '127.0.0.1';
    process.env.SUPABASE_URL = `http://127.0.0.1:${supabasePort}`;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
    process.env.SUPABASE_ANON_KEY = 'test-anon-key';
    process.env.FACTURAPRO_ALLOWED_EMAILS = [
        'admin@example.test',
        'migrated-owner@example.test',
        'colleague@example.test',
        'colleague-two@example.test',
        'colleague-three@example.test',
        'owner-two@example.test'
    ].join(',');
    process.env.SUPABASE_AUTH_REDIRECT_URL = 'https://facturapro.test/';
    process.env.FACTURAPRO_PROVISIONING_TOKEN = 'test-private-provisioning-token-long-32';
    process.env.FACTURAPRO_PLATFORM_EMAILS = 'admin@example.test';
    process.env.FACTURAPRO_SETUP_TOKEN = 'test-initial-setup-token-000000000001';
    process.env.CRON_SECRET = 'test-contract-cron-secret-at-least-32-characters';
    process.env.RESEND_API_KEY = 'test-resend-api-key';
    process.env.RESEND_FROM_EMAIL = 'FacturaPro <facturacion@example.test>';
    process.env.VERCEL = '1';
    ({ default: vercelHandler } = await import('./api/index.mjs'));
    ({ handleRequest: applicationHandler } = await import('./server.mjs'));
    vercelServer = createHttpServer(vercelHandler);
    await new Promise(resolve => vercelServer.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${vercelServer.address().port}`;
    applicationServer = createHttpServer(applicationHandler);
    await new Promise(resolve => applicationServer.listen(0, '127.0.0.1', resolve));
});

after(async () => {
    if (applicationServer?.listening) {
        applicationServer.close();
        await once(applicationServer, 'close');
    }
    if (vercelServer?.listening) {
        vercelServer.close();
        await once(vercelServer, 'close');
    }
    if (supabaseMock?.listening) {
        supabaseMock.close();
        await once(supabaseMock, 'close');
    }
});

test('local server serves the promotion page, system description, and application entry separately', async () => {
    const localUrl = `http://127.0.0.1:${applicationServer.address().port}`;
    const landing = await fetch(localUrl);
    assert.equal(landing.status, 200);
    assert.match(await landing.text(), /FacturaPro Panamá \| Facturación y gestión comercial/);

    const description = await fetch(`${localUrl}/que-es-facturapro.html`);
    assert.equal(description.status, 200);
    assert.match(await description.text(), /¿Qué es FacturaPro\?/);

    const application = await fetch(`${localUrl}/sistema_de_facturaci_n_comercial_panam_usd_itbms.html`);
    assert.equal(application.status, 200);
    assert.match(await application.text(), /id="auth-view"/);
});

test('server rejects a non-loopback listener', async () => {
    const process = spawn(globalThis.process.execPath, ['server.mjs'], {
        cwd: globalThis.process.cwd(),
        env: {
            ...globalThis.process.env,
            HOST: '0.0.0.0',
            SUPABASE_URL: 'http://127.0.0.1:1',
            SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
            VERCEL: ''
        },
        stdio: 'ignore'
    });
    const [exitCode] = await once(process, 'exit');
    assert.notEqual(exitCode, 0);
});

test('server requires a private setup token instead of logging one', async () => {
    const childEnv = {
        ...globalThis.process.env,
        HOST: '127.0.0.1',
        PORT: '0',
        SUPABASE_URL: globalThis.process.env.SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
        VERCEL: ''
    };
    delete childEnv.FACTURAPRO_SETUP_TOKEN;
    const child = spawn(globalThis.process.execPath, ['server.mjs'], {
        cwd: globalThis.process.cwd(),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const output = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => output.push(chunk));
    const timeout = setTimeout(() => child.kill('SIGTERM'), 2000);
    const [exitCode] = await once(child, 'exit');
    clearTimeout(timeout);
    const logs = Buffer.concat(output).toString();

    assert.equal(exitCode, 1);
    assert.match(logs, /FACTURAPRO_SETUP_TOKEN/);
    assert.doesNotMatch(logs, /Código de configuración inicial/);
});

test('Vercel API function exports a callable handler', () => {
    assert.equal(typeof vercelHandler, 'function');
});

test('dispatches Vercel API rewrites to the requested backend path', async () => {
    const status = await api('/api?path=auth%2Fstatus');
    assert.deepEqual(status, {
        setupRequired: true,
        migrationRequired: false,
        allowedLoginEmail: '',
        authenticated: false
    });
});

test('serves the compiled Tailwind stylesheet without the CDN runtime', async () => {
    const [htmlResponse, cssResponse] = await Promise.all([
        fetch(`${baseUrl}/sistema_de_facturaci_n_comercial_panam_usd_itbms.html`),
        fetch(`${baseUrl}/tailwind.css`)
    ]);
    const html = await htmlResponse.text();
    const css = await cssResponse.text();
    assert.equal(htmlResponse.status, 200);
    assert.match(html, /href="\/tailwind\.css"/);
    assert.doesNotMatch(html, /cdn\.tailwindcss\.com/);
    assert.equal(cssResponse.status, 200);
    assert.match(cssResponse.headers.get('content-type'), /text\/css/);
    assert.match(css, /\.hidden\s*\{\s*display:\s*none/);
});

test('build creates the Vercel public output directory with app assets', async () => {
    const [landing, description, html, css] = await Promise.all([
        readFile('public/index.html', 'utf8'),
        readFile('public/que-es-facturapro.html', 'utf8'),
        readFile('public/sistema_de_facturaci_n_comercial_panam_usd_itbms.html', 'utf8'),
        readFile('public/tailwind.css', 'utf8')
    ]);
    assert.match(landing, /Vista ilustrativa/);
    assert.match(description, /¿Qué es FacturaPro\?/);
    assert.match(html, /href="\/tailwind\.css"/);
    assert.match(css, /\.hidden\s*\{\s*display:\s*none/);
});

test('Supabase Auth and company RLS protect tenant-backed invoice operations', async () => {
    assert.deepEqual(await api('/api/auth/status'), {
        setupRequired: true,
        migrationRequired: false,
        allowedLoginEmail: '',
        authenticated: false
    });
    await api('/api/bootstrap', { expected: 401 });
    await api('/api/clients', { expected: 401 });
    await api('/api/contracts', { expected: 401 });
    await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'not-allowed@example.test', password: 'anything' },
        expected: 401
    });
    await api('/api/auth/setup', {
        method: 'POST',
        body: { username: 'admin', password: 'Correct-Horse-Battery-1' },
        expected: 403
    });
    await api('/api/auth/setup', {
        method: 'POST',
        body: { username: 'admin', password: 'short', setupToken: 'invalid' },
        expected: 403
    });
    await api('/api/auth/setup', {
        method: 'POST',
        body: { username: 'admin', password: 'short', setupToken: 'test-initial-setup-token-000000000001' },
        expected: 400
    });
    await api('/api/auth/setup', {
        method: 'POST',
        body: {
            email: 'not-allowed@example.test',
            companyName: 'Empresa no autorizada',
            password: 'Correct-Horse-Battery-1',
            setupToken: 'test-initial-setup-token-000000000001'
        },
        expected: 403
    });
    await api('/api/auth/setup', {
        method: 'POST',
        headers: { 'X-Forwarded-Proto': 'https' },
        body: {
            email: 'admin@example.test',
            companyName: 'Empresa inicial',
            password: 'Correct-Horse-Battery-1',
            setupToken: 'test-initial-setup-token-000000000001'
        },
        expected: 201
    });
    assert.match(lastSetCookieHeader, /;\s*Secure(?:;|,|$)/);
    assert.equal(tables.facturapro_companies.length, 1);
    assert.equal(tables.facturapro_memberships.length, 1);
    assert.deepEqual((await api('/api/bootstrap')).invoices, []);
    await api('/api/subscription', {
        method: 'PUT',
        body: { state: { planId: 'profesional', dueDate: '2027-01-01', payments: [], requests: [] } }
    });
    const storedSubscription = await api('/api/subscription');
    assert.equal(storedSubscription.state.planId, 'profesional');
    assert.equal(storedSubscription.state.dueDate, '2027-01-01');
    await api('/api/payables', {
        method: 'PUT',
        body: { payables: [{ id: 'pay-1', provider: 'Proveedor Demo', concept: 'Servicio', amount: 25.5, dueDate: '2027-01-10', method: 'Transferencia', notes: '' }] }
    });
    const storedPayables = await api('/api/payables');
    assert.equal(storedPayables.payables.length, 1);
    assert.equal(storedPayables.payables[0].amount, 25.5);
    await api('/api/providers', {
        method: 'PUT',
        body: { providers: [{ id: 'prv-1', name: 'Proveedor Demo', account: 'Banco General 123', location: 'Ciudad de Panamá', notes: 'Transferencia' }] }
    });
    const storedProviders = await api('/api/providers');
    assert.equal(storedProviders.providers.length, 1);
    assert.equal(storedProviders.providers[0].account, 'Banco General 123');
    const platformBootstrap = await api('/api/bootstrap');
    assert.equal(platformBootstrap.platformAdmin, true);
    const platformCompanyId = tables.facturapro_companies[0].id;
    const platformCompanies = await api('/api/platform/companies');
    assert.ok(platformCompanies.companies.some(company => company.id === platformCompanyId));
    const { token: integrationToken } = await api(
        `/api/platform/companies/${platformCompanyId}/payment-token`,
        { method: 'POST', body: {}, expected: 201 }
    );
    assert.match(integrationToken, /^[A-Za-z0-9_-]{30,}$/);
    const intakeResponse = await fetch(`${baseUrl}/api/payment-intake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            companyId: platformCompanyId,
            token: integrationToken,
            amount: 50,
            currency: 'USD',
            paidAt: '2026-12-13',
            method: 'Transferencia',
            reference: 'REF-1',
            source: 'Nexo',
            reportedByName: 'Nexo',
            receiptName: 'recibo.pdf',
            receiptContentType: 'application/pdf',
            receiptContentBase64: Buffer.from('recibo de prueba').toString('base64')
        })
    });
    assert.equal(intakeResponse.status, 201);
    const intake = await intakeResponse.json();
    assert.equal(intake.status, 'Pendiente');
    const reportedPayment = (await api('/api/platform/payments')).payments
        .find(payment => payment.id === intake.id);
    assert.ok(reportedPayment);
    assert.equal(reportedPayment.companyName, 'Empresa inicial');
    assert.equal(reportedPayment.amount, 50);
    assert.equal(reportedPayment.source, 'Nexo');
    await api(`/api/platform/payments/${intake.id}/review`, {
        method: 'POST',
        body: { companyId: platformCompanyId, status: 'Aprobado', note: 'Verificado' }
    });
    const reviewedPayment = (await api('/api/platform/payments')).payments
        .find(payment => payment.id === intake.id);
    assert.equal(reviewedPayment.status, 'Aprobado');
    const receiptFile = await api(`/api/platform/payments/${intake.id}/receipt?companyId=${platformCompanyId}`);
    assert.equal(receiptFile.fileName, 'recibo.pdf');
    assert.equal(receiptFile.contentType, 'application/pdf');
    const rejectedIntake = await fetch(`${baseUrl}/api/payment-intake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: platformCompanyId, token: 'incorrecto', amount: 10, paidAt: '2026-12-13' })
    });
    assert.equal(rejectedIntake.status, 401);
    const linkResponse = await fetch(`${baseUrl}/api/payment-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: platformCompanyId, token: integrationToken, service: 'Nexo' })
    });
    assert.equal(linkResponse.status, 200);
    const linkedCompany = await linkResponse.json();
    assert.equal(linkedCompany.company.name, 'Empresa inicial');
    assert.equal(linkedCompany.service, 'Nexo');
    const paymentLinks = (await api('/api/platform/payments')).links;
    assert.ok(paymentLinks.some(item => item.companyId === platformCompanyId && item.service === 'Nexo'));
    const rejectedLink = await fetch(`${baseUrl}/api/payment-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ companyId: platformCompanyId, token: 'incorrecto', service: 'Nexo' })
    });
    assert.equal(rejectedLink.status, 401);
    const serviceContract = (await api('/api/platform/contracts', {
        method: 'POST',
        body: {
            companyId: platformCompanyId,
            app: 'FacturaPro',
            title: 'Contrato de prueba',
            amount: 100,
            currency: 'USD',
            billingCycle: 'Mensual',
            startDate: '2026-12-01',
            endDate: '',
            clientEmail: 'cliente@example.test',
            description: 'Servicio de prueba',
            clauses: 'Condición 1'
        },
        expected: 201
    })).contract;
    assert.equal(serviceContract.companyName, 'Empresa inicial');
    const serviceInvoice = (await api(`/api/platform/contracts/${serviceContract.id}/invoices`, {
        method: 'POST',
        body: { companyId: platformCompanyId, period: '2026-12', amount: 100, dueDate: '2026-12-20' },
        expected: 201
    })).invoice;
    assert.equal(serviceInvoice.status, 'Pendiente');
    const sharedService = await api(`/api/platform/contracts/${serviceContract.id}/share`, {
        method: 'POST',
        body: { companyId: platformCompanyId }
    });
    assert.match(sharedService.url, /\/portal-contrato\.html\?token=/);
    const servicePortal = await fetch(`${baseUrl}/api/contract-portal?token=${encodeURIComponent(sharedService.token)}`);
    assert.equal(servicePortal.status, 200);
    const servicePortalData = await servicePortal.json();
    assert.equal(servicePortalData.contract.description, 'Contrato de prueba');
    assert.equal(servicePortalData.invoices.length, 1);
    const serviceRecords = await api('/api/platform/contracts');
    assert.ok(serviceRecords.contracts.some(item => item.id === serviceContract.id));
    assert.ok(serviceRecords.invoices.some(item => item.id === serviceInvoice.id));
    const correctionResponse = await fetch(`${baseUrl}/api/contract-portal/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            token: sharedService.token,
            invoiceId: serviceInvoice.id,
            action: 'correction',
            message: 'El monto no coincide con lo acordado'
        })
    });
    assert.equal(correctionResponse.status, 200);
    const receiptResponse = await fetch(`${baseUrl}/api/contract-portal/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            token: sharedService.token,
            invoiceId: serviceInvoice.id,
            action: 'receipt',
            fileName: 'comprobante.pdf',
            contentType: 'application/pdf',
            contentBase64: Buffer.from('comprobante de prueba').toString('base64')
        })
    });
    assert.equal(receiptResponse.status, 200);
    const portalAfterActions = await (await fetch(`${baseUrl}/api/contract-portal?token=${encodeURIComponent(sharedService.token)}`)).json();
    assert.equal(portalAfterActions.invoices[0].correction, 'El monto no coincide con lo acordado');
    assert.equal(portalAfterActions.invoices[0].receipt.name, 'comprobante.pdf');
    const invoiceWithNotes = (await api('/api/platform/contracts')).invoices.find(item => item.id === serviceInvoice.id);
    assert.equal(invoiceWithNotes.correction, 'El monto no coincide con lo acordado');
    assert.equal(invoiceWithNotes.receiptName, 'comprobante.pdf');
    const receiptDownload = await api(`/api/platform/contract-invoices/${serviceInvoice.id}/receipt?companyId=${platformCompanyId}`);
    assert.equal(receiptDownload.fileName, 'comprobante.pdf');
    await api(`/api/platform/contract-invoices/${serviceInvoice.id}`, {
        method: 'PATCH',
        body: { companyId: platformCompanyId, status: 'Pagada' }
    });
    const unauthorizedUser = {
        id: '99999999-0000-4000-8000-000000000001',
        email: 'not-allowed@example.test'
    };
    authUsers.set(unauthorizedUser.email, { user: unauthorizedUser, password: 'irrelevant' });
    accessTokenUserIds.set('test-unauthorized-access', unauthorizedUser.id);
    await api('/api/auth/exchange', {
        method: 'POST',
        body: {
            accessToken: 'test-unauthorized-access',
            refreshToken: 'test-unauthorized-refresh'
        },
        expected: 403
    });
    const unauthorizedStatus = await api('/api/auth/status', {
        headers: {
            Cookie: 'facturapro_access=test-unauthorized-access; facturapro_refresh=test-unauthorized-refresh'
        }
    });
    assert.equal(unauthorizedStatus.authenticated, false);
    assert.match(lastSetCookieHeader, /facturapro_access=.*Max-Age=0/);
    await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'admin@example.test', password: 'Correct-Horse-Battery-1' }
    });

    const serverlessRequest = {
        method: 'POST',
        url: '/api/auth/login',
        headers: {
            host: 'facturapro.test',
            origin: 'https://facturapro.test',
            'x-forwarded-proto': 'https'
        },
        socket: null,
        async *[Symbol.asyncIterator]() {
            yield Buffer.from(JSON.stringify({
                email: 'admin@example.test',
                password: 'Correct-Horse-Battery-1'
            }));
        }
    };
    const serverlessResponse = {
        headers: {},
        writeHead(status, headers) {
            this.statusCode = status;
            Object.assign(this.headers, headers);
        },
        setHeader(name, value) {
            this.headers[name] = value;
        },
        end(body) {
            this.body = body;
        }
    };
    await applicationHandler(serverlessRequest, serverlessResponse);
    assert.equal(serverlessResponse.statusCode, 200);
    assert.match(serverlessResponse.headers['Set-Cookie'].join(', '), /;\s*Secure(?:;|,|$)/);

    assert.deepEqual((await api('/api/clients')).clients, []);
    const clients = [{
        id: 'client-1',
        name: 'Cliente de prueba',
        ruc: '123456-1-123',
        dv: '12',
        phone: '+507 6000-0000',
        email: 'cliente@example.com',
        address: 'Ciudad de Panamá'
    }];
    assert.deepEqual((await api('/api/clients', {
        method: 'PUT',
        body: { client: clients[0] }
    })).client, clients[0]);
    assert.deepEqual((await api('/api/clients')).clients, clients);
    const updatedClient = { ...clients[0], phone: '+507 6999-0000' };
    assert.deepEqual((await api('/api/clients', {
        method: 'PUT',
        body: { client: updatedClient }
    })).client, updatedClient);
    const secondClient = { ...clients[0], id: 'client-2', name: 'Segundo cliente', email: 'segundo@example.com' };
    await api('/api/clients', { method: 'PUT', body: { client: secondClient } });
    assert.deepEqual((await api('/api/clients')).clients, [updatedClient, secondClient]);
    await api('/api/clients', {
        method: 'PUT',
        body: { client: { ...updatedClient, email: 'correo-invalido' } },
        expected: 400
    });
    assert.deepEqual((await api('/api/clients')).clients, [updatedClient, secondClient]);

    const today = getPanamaDate();
    const newContract = {
        clientId: 'client-1',
        description: 'Soporte técnico',
        billingIntervalDays: 5,
        defaultChargeAmount: 100.5,
        startDate: today,
        endDate: '',
        notes: 'Atención remota'
    };
    await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, defaultChargeAmount: 0 },
        expected: 400
    });
    const createdContract = (await api('/api/contracts', {
        method: 'PUT',
        body: newContract,
        expected: 201
    })).contract;
    assert.equal(createdContract.clientName, updatedClient.name);
    assert.equal(createdContract.billingIntervalDays, 5);
    assert.equal(createdContract.defaultChargeAmount, 100.5);
    assert.equal(createdContract.invoiceTitle, '');
    assert.equal(createdContract.startDate, today);
    assert.deepEqual(createdContract.payments, []);
    assert.deepEqual((await api('/api/contracts')).contracts.map(({ id }) => id), [createdContract.id]);
    await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, id: createdContract.id, endDate: addDays(today, -1) },
        expected: 400
    });
    await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, billingIntervalDays: 31 },
        expected: 400
    });
    await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, billingIntervalDays: 364 },
        expected: 400
    });
    await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, paymentMethod: 'Bitcoin' },
        expected: 400
    });
    await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, invoiceTitle: 123 },
        expected: 400
    });
    await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, clientId: 'unknown-client' },
        expected: 400
    });
    const contractPath = `/api/contracts/${createdContract.id}`;
    await api(`${contractPath}/collection/start`, { method: 'POST' });
    const activatedContract = (await api('/api/contracts')).contracts[0];
    const firstDueDate = today;
    assert.equal(activatedContract.collectionStartedAt, today);
    assert.equal(activatedContract.nextChargeDate, firstDueDate);

    await api(`${contractPath}/charges/${firstDueDate}`, {
        method: 'PUT',
        body: { amount: 125.5 }
    });
    await api(`${contractPath}/charges/${firstDueDate}`, {
        method: 'PUT',
        body: { amount: 0.001 },
        expected: 400
    });
    const paymentPath = `${contractPath}/charges/${firstDueDate}/payment`;
    await api(paymentPath, { method: 'PUT', body: { paidAt: addDays(today, 1) }, expected: 400 });
    await api(paymentPath, { method: 'PUT', body: { paidAt: today } });
    const paidContract = (await api('/api/contracts')).contracts[0];
    assert.equal(paidContract.charges[0].amount, 125.5);
    assert.equal(paidContract.charges[0].paidAt, today);
    assert.equal(paidContract.nextChargeDate, addDays(firstDueDate, 5));

    await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, id: createdContract.id, billingIntervalDays: 6 },
        expected: 400
    });
    await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, id: createdContract.id, defaultChargeAmount: 200.75 }
    });
    const updatedPlan = (await api('/api/contracts')).contracts[0];
    assert.equal(updatedPlan.defaultChargeAmount, 200.75);
    assert.equal(updatedPlan.charges[0].amount, 125.5);
    await api(paymentPath, { method: 'DELETE' });
    const reversedContract = (await api('/api/contracts')).contracts[0];
    assert.equal(reversedContract.charges[0].paidAt, '');
    assert.equal(reversedContract.nextChargeDate, firstDueDate);

    const sharedContract = await api(`${contractPath}/share`, { method: 'POST', body: {} });
    assert.match(sharedContract.url, /\/portal-contrato\.html\?token=/);
    const portalResponse = await fetch(`${baseUrl}/api/contract-portal?token=${encodeURIComponent(sharedContract.token)}`);
    assert.equal(portalResponse.status, 200);
    const portal = await portalResponse.json();
    assert.equal(portal.contract.id, createdContract.id);
    assert.equal(portal.contract.description, 'Soporte técnico');
    assert.equal(portal.contract.clientName, updatedClient.name);
    assert.equal((await fetch(`${baseUrl}/api/contract-portal?token=token-invalido`)).status, 404);

    await api(`/api/contracts/${createdContract.id}`, { method: 'DELETE' });
    assert.deepEqual((await api('/api/contracts')).contracts, []);
    assert.equal(tables.facturapro_settings.some(row => row.key.startsWith(`contract-payment:${createdContract.id}:`)), false);
    assert.equal(tables.facturapro_settings.some(row => row.key.startsWith(`contract-charge:${createdContract.id}:`)), false);

    const annualContract = (await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, billingIntervalDays: 365, description: 'Plan anual' },
        expected: 201
    })).contract;
    assert.equal(annualContract.billingIntervalDays, 365);
    const annualContractPath = `/api/contracts/${annualContract.id}`;
    const activatedAnnualContract = (await api(`${annualContractPath}/collection/start`, {
        method: 'POST'
    })).contract;
    assert.equal(activatedAnnualContract.nextChargeDate, today);
    await api(annualContractPath, { method: 'DELETE' });

    const earlyPaymentContract = (await api('/api/contracts', {
        method: 'PUT',
        body: { ...newContract, clientId: 'client-2', description: 'Pago anticipado', defaultChargeAmount: 50 },
        expected: 201
    })).contract;
    const earlyPaymentPath = `/api/contracts/${earlyPaymentContract.id}`;
    await api(`${earlyPaymentPath}/collection/start`, { method: 'POST' });
    const futureDueDate = today;
    await api(`${earlyPaymentPath}/charges/${futureDueDate}/payment`, {
        method: 'PUT',
        body: { paidAt: today }
    });
    const earlyPaidContract = (await api('/api/contracts')).contracts
        .find(contract => contract.id === earlyPaymentContract.id);
    assert.equal(earlyPaidContract.nextChargeDate, addDays(futureDueDate, 5));
    assert.equal(earlyPaidContract.charges[0].amount, 50);
    await api(earlyPaymentPath, { method: 'DELETE' });

    await api('/api/cron/contracts', { expected: 401 });
    const automatedContract = (await api('/api/contracts', {
        method: 'PUT',
        body: {
            ...newContract,
            clientId: 'client-2',
            description: 'Servicio recurrente',
            invoiceTitle: 'Soporte ejecutivo',
            defaultChargeAmount: 75,
            generateInvoices: true,
            sendInvoiceEmail: true,
            billItbms: false,
            paymentMethod: 'Yappy Comercial'
        },
        expected: 201
    })).contract;
    assert.equal(automatedContract.generateInvoices, true);
    assert.equal(automatedContract.sendInvoiceEmail, true);
    assert.equal(automatedContract.billItbms, false);
    assert.equal(automatedContract.paymentMethod, 'Yappy Comercial');
    const automatedContractPath = `/api/contracts/${automatedContract.id}`;
    await api(`${automatedContractPath}/collection/start`, { method: 'POST' });
    const storedAutomatedContract = tables.facturapro_settings.find(row =>
        row.key === `contract:${automatedContract.id}`
    );
    storedAutomatedContract.value.collectionStartedAt = addDays(today, -6);
    await api('/api/settings/issuer', {
        method: 'PUT',
        body: { paymentDetails: { 'Yappy Comercial': 'Cuenta Yappy de prueba' } }
    });

    const originalFetch = globalThis.fetch;
    const resendRequests = [];
    const resendIdempotencyKeys = [];
    const resendRequestBodies = [];
    globalThis.fetch = async (input, options) => {
        if (String(input) === 'https://api.resend.com/emails') {
            resendRequests.push(JSON.parse(options.body));
            resendIdempotencyKeys.push(options.headers['Idempotency-Key']);
            resendRequestBodies.push(options.body);
            if (resendRequests.length <= 2) {
                return new Response(JSON.stringify({
                    name: 'validation_error',
                    message: 'The example.com domain is not verified.'
                }), {
                    status: 403,
                    headers: { 'Content-Type': 'application/json' }
                });
            }
            return new Response(JSON.stringify({ id: `test-email-${resendRequests.length}` }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        }
        return originalFetch(input, options);
    };
    try {
        const automation = await api('/api/cron/contracts', {
            headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
            expected: 500
        });
        assert.equal(automation.failed.length, 1);
        assert.equal(automation.created, 1);
        assert.equal(automation.emailed, 0);
        assert.equal(resendRequests.length, 1);
        assert.equal(resendRequests[0].to[0], secondClient.email);
        assert.match(resendRequests[0].subject, /Soporte ejecutivo/);
        assert.match(resendRequests[0].html, /Soporte ejecutivo/);
        assert.match(resendRequests[0].html, /Resumen de cargos/);
        assert.match(resendRequests[0].html, /TOTAL A PAGAR/);
        assert.match(resendRequests[0].html, /Método de pago: Yappy Comercial/);
        assert.match(resendRequests[0].html, /Instrucciones: Cuenta Yappy de prueba/);
        assert.match(resendRequests[0].text, /Fecha de vencimiento:/);
        const attachment = Buffer.from(resendRequests[0].attachments[0].content, 'base64');
        assert.equal(attachment.subarray(0, 5).toString(), '%PDF-');
        const generatedInvoice = (await api('/api/invoices')).invoices
            .find(item => item.automaticContract?.contractId === automatedContract.id);
        assert.ok(generatedInvoice);
        assert.equal(generatedInvoice.status, 'Pendiente');
        assert.equal(generatedInvoice.number, 'C-FAC-0001-SC');
        assert.equal(generatedInvoice.title, 'Soporte ejecutivo');
        assert.equal(generatedInvoice.paymentMethod, 'Yappy Comercial');
        assert.equal(generatedInvoice.items[0].itbms, false);
        assert.equal(generatedInvoice.totals.grandTotal, 75);
        assert.equal(generatedInvoice.automaticContract.email.status, 'failed');
        assert.match(generatedInvoice.automaticContract.email.error, /HTTP 403/);
        assert.match(generatedInvoice.automaticContract.email.error, /domain is not verified/);
        const storedGeneratedInvoice = tables.facturapro_invoices.find(row =>
            row.id === generatedInvoice.id
        );
        storedGeneratedInvoice.number = 'C-FAC-0000-SC';
        storedGeneratedInvoice.payload = {
            ...storedGeneratedInvoice.payload,
            number: storedGeneratedInvoice.number
        };
        invoiceSequences.set(tables.facturapro_companies[0].id, 0);
        const migratedInvoice = (await api('/api/bootstrap')).invoices
            .find(item => item.id === generatedInvoice.id);
        assert.equal(migratedInvoice.number, 'C-FAC-0001-SC');
        assert.equal(migratedInvoice.paymentMethod, 'Yappy Comercial');
        const migratedStorageRow = tables.facturapro_invoices.find(row =>
            row.id === generatedInvoice.id
        );
        migratedStorageRow.number = 'FAC-REC-20261207-LEGACY';
        migratedStorageRow.payload = {
            ...migratedStorageRow.payload,
            number: migratedStorageRow.number
        };
        const retryFailure = await api(`/api/invoices/${generatedInvoice.id}/email/retry`, {
            method: 'POST',
            body: {},
            expected: 502
        });
        assert.match(retryFailure.error, /domain is not verified/);
        assert.equal(retryFailure.invoice.automaticContract.email.status, 'failed');
        assert.equal(retryFailure.invoice.number, 'C-FAC-0002-SC');
        const retryResult = await api(`/api/invoices/${generatedInvoice.id}/email/retry`, {
            method: 'POST',
            body: {}
        });
        assert.equal(retryResult.invoice.automaticContract.email.status, 'sent');
        assert.equal(retryResult.invoice.number, 'C-FAC-0002-SC');
        assert.notEqual(resendIdempotencyKeys[0], resendIdempotencyKeys[1]);
        assert.equal(resendIdempotencyKeys[1], resendIdempotencyKeys[2]);
        assert.equal(resendRequestBodies[1], resendRequestBodies[2]);
        const secondAutomation = await api('/api/cron/contracts', {
            headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` }
        });
        assert.equal(secondAutomation.created, 0);
        assert.equal(secondAutomation.emailed, 0);
        assert.equal(resendRequests.length, 3);

        const makeReminderInvoice = (id, dueDate, status = 'Pendiente') => ({
            id,
            number: `FAC-${id}`,
            status,
            date: addDays(dueDate, -1),
            dueDate,
            paymentTerms: 'Contado',
            client: { name: secondClient.name, email: secondClient.email },
            items: [{ id: `line-${id}`, qty: 1, price: 10, description: 'Servicio', itbms: false }],
            discountType: 'none',
            discountValue: 0,
            notes: '',
            ...(status === 'Anulada' ? { voidReason: 'Factura duplicada' } : {})
        });
        const reminderInvoices = [
            makeReminderInvoice('reminder-due', today),
            makeReminderInvoice('reminder-three-days', addDays(today, -3)),
            makeReminderInvoice('reminder-seven-days', addDays(today, -7))
        ];
        for (const reminderInvoice of reminderInvoices) {
            const result = await api('/api/invoices', {
                method: 'POST',
                body: reminderInvoice,
                expected: 201
            });
            assert.equal(result.invoice.auditTrail[0].action, 'created');
        }
        await api('/api/invoices', {
            method: 'POST',
            body: makeReminderInvoice('reminder-paid', addDays(today, -3), 'Pagada'),
            expected: 201
        });
        await api('/api/invoices', {
            method: 'POST',
            body: makeReminderInvoice('reminder-void', addDays(today, -7), 'Anulada'),
            expected: 201
        });
        const reminderAutomation = await api('/api/cron/contracts', {
            headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` }
        });
        assert.ok(reminderAutomation.reminders.sent >= 3);
        assert.equal(reminderAutomation.failed.length, 0);
        const reminderEmails = resendRequests.filter(email =>
            email.subject.includes('Recordatorio:') &&
            reminderInvoices.some(invoice => email.subject.includes(invoice.number))
        );
        assert.equal(reminderEmails.length, 3);
        assert.match(reminderEmails.find(email => email.subject.includes('FAC-reminder-due')).subject, /vencimiento hoy/);
        assert.match(reminderEmails.find(email => email.subject.includes('FAC-reminder-three-days')).subject, /3 días/);
        assert.match(reminderEmails.find(email => email.subject.includes('FAC-reminder-seven-days')).subject, /7 días/);
        assert.ok(reminderEmails.every(email => email.attachments[0].filename.endsWith('.pdf')));
        const duplicateReminderAutomation = await api('/api/cron/contracts', {
            headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` }
        });
        assert.equal(duplicateReminderAutomation.reminders.sent, 0);
        assert.ok(duplicateReminderAutomation.reminders.skipped >= 3);
        const reminderHistory = (await api('/api/invoices')).invoices;
        for (const reminderInvoice of reminderInvoices) {
            const savedInvoice = reminderHistory.find(invoice => invoice.id === reminderInvoice.id);
            assert.equal(savedInvoice.reminders.length, 1);
            assert.equal(savedInvoice.reminders[0].status, 'sent');
        }
        assert.equal(reminderHistory.find(invoice => invoice.id === 'reminder-paid').reminders.length, 0);
        assert.equal(reminderHistory.find(invoice => invoice.id === 'reminder-void').reminders.length, 0);
        for (const reminderInvoice of [
            ...reminderInvoices,
            makeReminderInvoice('reminder-paid', addDays(today, -3), 'Pagada'),
            makeReminderInvoice('reminder-void', addDays(today, -7), 'Anulada')
        ]) {
            await api(`/api/invoices/${reminderInvoice.id}`, { method: 'DELETE' });
        }

        const staleEmailContract = (await api('/api/contracts', {
            method: 'PUT',
            body: {
                ...newContract,
                clientId: 'client-2',
                description: 'Servicio sin correo vigente',
                generateInvoices: true,
                sendInvoiceEmail: true
            },
            expected: 201
        })).contract;
        const staleEmailContractPath = `/api/contracts/${staleEmailContract.id}`;
        await api(`${staleEmailContractPath}/collection/start`, { method: 'POST' });
        tables.facturapro_settings.find(row =>
            row.key === `contract:${staleEmailContract.id}`
        ).value.collectionStartedAt = addDays(today, -6);
        await api('/api/clients', {
            method: 'PUT',
            body: { client: { ...secondClient, email: '' } }
        });
        const missingEmailAutomation = await api('/api/cron/contracts', {
            headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
            expected: 500
        });
        assert.equal(missingEmailAutomation.failed.length, 1);
        assert.equal(missingEmailAutomation.created, 1);
        assert.equal(resendRequests.length, 6);
        const invoiceWithoutCurrentEmail = (await api('/api/invoices')).invoices
            .find(item => item.automaticContract?.contractId === staleEmailContract.id);
        assert.ok(invoiceWithoutCurrentEmail);
        assert.equal(invoiceWithoutCurrentEmail.number, 'C-FAC-0003-SC');
        assert.equal(invoiceWithoutCurrentEmail.client.email, '');
        await api(`/api/invoices/${invoiceWithoutCurrentEmail.id}`, { method: 'DELETE' });
        await api(staleEmailContractPath, { method: 'DELETE' });
        await api('/api/clients', { method: 'PUT', body: { client: secondClient } });
        await api(`/api/invoices/${generatedInvoice.id}`, { method: 'DELETE' });

        const manualContract = (await api('/api/contracts', {
            method: 'PUT',
            body: {
                ...newContract,
                clientId: 'client-2',
                description: 'Servicio con factura manual'
            },
            expected: 201
        })).contract;
        const manualContractPath = `/api/contracts/${manualContract.id}`;
        await api(`${manualContractPath}/collection/start`, { method: 'POST' });
        missingInvoiceSequenceRpc = true;
        const schemaFailure = await api(`${manualContractPath}/invoices`, {
            method: 'POST',
            body: {},
            expected: 503
        });
        missingInvoiceSequenceRpc = false;
        assert.match(schemaFailure.error, /supabase\/schema\.sql actualizado/);
        const manualInvoiceResult = await api(`${manualContractPath}/invoices`, {
            method: 'POST',
            body: {}
        });
        assert.equal(manualInvoiceResult.created, true);
        assert.equal(manualInvoiceResult.emailed, true);
        assert.equal(manualInvoiceResult.invoice.automaticContract.contractId, manualContract.id);
        assert.equal(manualInvoiceResult.invoice.dueDate, today);
        assert.equal(manualInvoiceResult.invoice.number, 'C-FAC-0004-SC');
        assert.equal(resendRequests.length, 7);
        const repeatedManualInvoice = await api(`${manualContractPath}/invoices`, {
            method: 'POST',
            body: {}
        });
        assert.equal(repeatedManualInvoice.created, false);
        assert.equal(repeatedManualInvoice.alreadySent, true);
        assert.equal(repeatedManualInvoice.invoice.id, manualInvoiceResult.invoice.id);
        assert.equal(resendRequests.length, 7);
        assert.equal((await api('/api/invoices')).invoices
            .filter(invoice => invoice.automaticContract?.contractId === manualContract.id).length, 1);
        await api(`/api/invoices/${manualInvoiceResult.invoice.id}`, { method: 'DELETE' });
        await api(manualContractPath, { method: 'DELETE' });
    } finally {
        globalThis.fetch = originalFetch;
    }

    await api('/api/clients/client-1', { method: 'DELETE' });
    assert.deepEqual((await api('/api/clients')).clients, [secondClient]);
    await api('/api/clients/client-1', { method: 'DELETE', expected: 404 });
    await api('/api/clients/client-2', { method: 'DELETE' });

    const issuer = await api('/api/settings/issuer', {
        method: 'PUT',
        body: { name: 'Empresa de prueba', achDetails: 'Banco y cuenta ACH de prueba' }
    });
    assert.equal(issuer.issuer.achDetails, 'Banco y cuenta ACH de prueba');
    assert.equal(issuer.issuer.paymentDetails['Transferencia Bancaria (ACH)'], 'Banco y cuenta ACH de prueba');

    const paymentDetails = {
        'Transferencia Bancaria (ACH)': 'Cuenta ACH actualizada',
        'Yappy Comercial': 'Yappy de prueba'
    };
    const updatedIssuer = await api('/api/settings/issuer', {
        method: 'PUT',
        body: { name: 'Empresa de prueba', paymentDetails }
    });
    assert.equal(updatedIssuer.issuer.paymentDetails['Transferencia Bancaria (ACH)'], 'Cuenta ACH actualizada');
    assert.equal(updatedIssuer.issuer.paymentDetails['Yappy Comercial'], 'Yappy de prueba');
    await api('/api/settings/issuer', {
        method: 'PUT',
        body: { paymentDetails: { 'Yappy Comercial': 'x'.repeat(501) } },
        expected: 400
    });
    const bootstrap = await api('/api/bootstrap');
    const bootstrappedIssuer = bootstrap.issuer;
    assert.equal(bootstrap.resendConfigured, true);
    assert.equal(typeof bootstrap.company.id, 'string');
    assert.equal(bootstrap.company.plan, 'basic');
    assert.equal(bootstrap.company.role, 'owner');
    assert.equal(bootstrappedIssuer.achDetails, 'Cuenta ACH actualizada');
    assert.equal(bootstrappedIssuer.paymentDetails['Yappy Comercial'], 'Yappy de prueba');

    const invoice = {
        id: 'test-invoice',
        number: 'FAC-0001',
        status: 'Pendiente',
        date: '2026-11-18',
        dueDate: '2026-12-03',
        paymentTerms: 'Contado',
        client: { name: 'Cliente de prueba' },
        items: [{ id: 1, qty: 1, price: 100, description: 'Servicio', itbms: true }],
        discountType: 'none',
        discountValue: 0,
        notes: '',
        totals: { grandTotal: 0 }
    };
    const saved = await api('/api/invoices', { method: 'POST', body: invoice, expected: 201 });
    assert.equal(saved.invoice.totals.grandTotal, 107);
    await api('/api/invoices', {
        method: 'POST',
        body: { ...invoice, id: 'invalid-date-invoice', dueDate: '2026-02-31' },
        expected: 400
    });
    const paidInvoice = (await api('/api/invoices/test-invoice/status', {
        method: 'PATCH',
        body: { status: 'Pagada' }
    })).invoice;
    assert.equal(paidInvoice.status, 'Pagada');
    assert.equal(paidInvoice.paidAt, getPanamaDate());
    assert.equal(paidInvoice.auditTrail.at(-1).action, 'payment_registered');
    assert.equal(paidInvoice.auditTrail.at(-1).previousStatus, 'Pendiente');
    const voidInvoice = await api('/api/invoices', {
        method: 'POST',
        body: { ...invoice, id: 'audit-void-invoice', number: 'FAC-VOID' },
        expected: 201
    });
    assert.equal(voidInvoice.invoice.auditTrail[0].action, 'created');
    await api('/api/invoices/audit-void-invoice/status', {
        method: 'PATCH',
        body: { status: 'Anulada' },
        expected: 400
    });
    const auditedVoidInvoice = (await api('/api/invoices/audit-void-invoice/status', {
        method: 'PATCH',
        body: { status: 'Anulada', reason: 'Registro duplicado' }
    })).invoice;
    assert.equal(auditedVoidInvoice.voidReason, 'Registro duplicado');
    assert.equal(auditedVoidInvoice.auditTrail.at(-1).action, 'voided');
    assert.equal(auditedVoidInvoice.auditTrail.at(-1).reason, 'Registro duplicado');

    await api('/api/auth/logout', { method: 'POST', body: {} });
    assert.deepEqual(await api('/api/auth/status'), {
        setupRequired: false,
        migrationRequired: false,
        allowedLoginEmail: '',
        authenticated: false
    });
    await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'admin@example.test', password: 'incorrect-password' },
        expected: 401
    });
    await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'admin@example.test', password: 'Correct-Horse-Battery-1' }
    });
    assert.equal((await api('/api/invoices')).invoices
        .find(item => item.id === 'test-invoice').status, 'Pagada');

    await api('/api/invoices/test-invoice', { method: 'DELETE' });
    await api('/api/invoices/audit-void-invoice', { method: 'DELETE' });
    const migrated = await api('/api/migrate', {
        method: 'POST',
        body: {
            issuer: { name: 'Empresa migrada' },
            invoices: [{ ...invoice, id: 'legacy-1', number: 'FAC-LEGACY' }]
        }
    });
    assert.equal(migrated.issuer.name, 'Empresa migrada');
    assert.equal(migrated.invoices[0].id, 'legacy-1');

    await api('/api/team/invitations', {
        method: 'POST',
        body: { email: 'colleague@example.test' },
        expected: 201
    });
    const teammate = authUsers.get('colleague@example.test');
    assert.ok(tables.facturapro_memberships.some(row =>
        row.user_id === teammate.user.id && row.empresa_id === tables.facturapro_companies[0].id && row.role === 'member'
    ));
    await api('/api/team/invitations', {
        method: 'POST',
        body: { email: 'colleague-two@example.test' },
        expected: 201
    });
    await api('/api/team/invitations', {
        method: 'POST',
        body: { email: 'colleague-three@example.test' },
        expected: 409
    });
    assert.equal((await api('/api/team/members')).members.length, 3);

    const teammateAccessToken = `test-invite-${teammate.user.id}`;
    accessTokenUserIds.set(teammateAccessToken, teammate.user.id);
    await api('/api/auth/exchange', {
        method: 'POST',
        body: {
            accessToken: teammateAccessToken,
            refreshToken: `test-refresh-${teammate.user.id}`,
            expiresIn: 3600
        }
    });
    await api('/api/team/members', { expected: 403 });
    await api('/api/team/invitations', {
        method: 'POST',
        body: { email: 'not-allowed@example.test' },
        expected: 403
    });
    await api('/api/auth/logout', { method: 'POST', body: {} });
    await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'admin@example.test', password: 'Correct-Horse-Battery-1' }
    });

    await api('/api/provision/companies', {
        method: 'POST',
        body: { companyName: 'Empresa dos', email: 'owner-two@example.test' },
        expected: 401
    });
    const provisioned = await api('/api/provision/companies', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.FACTURAPRO_PROVISIONING_TOKEN}` },
        body: { companyName: 'Empresa dos', email: 'owner-two@example.test' },
        expected: 201
    });
    const secondTenantId = provisioned.company.id;
    const secondOwner = authUsers.get('owner-two@example.test');
    const inviteAccessToken = `test-invite-${secondOwner.user.id}`;
    accessTokenUserIds.set(inviteAccessToken, secondOwner.user.id);
    await api('/api/auth/exchange', {
        method: 'POST',
        body: {
            accessToken: inviteAccessToken,
            refreshToken: `test-refresh-${secondOwner.user.id}`,
            expiresIn: 3600
        }
    });
    assert.deepEqual((await api('/api/clients')).clients, []);
    assert.deepEqual((await api('/api/invoices')).invoices, []);
    await api('/api/auth/password', {
        method: 'PUT',
        body: { password: 'short' },
        expected: 400
    });
    await api('/api/auth/password', {
        method: 'PUT',
        body: { password: 'New-Owner-Password-123' }
    });
    await api('/api/invoices', {
        method: 'POST',
        body: { ...invoice, id: 'tenant-two-invoice', empresa_id: 'legacy-company' },
        expected: 201
    });
    assert.equal(tables.facturapro_invoices.find(row => row.id === 'tenant-two-invoice').empresa_id, secondTenantId);
    await api('/api/auth/logout', { method: 'POST', body: {} });
    await api('/api/auth/login', {
        method: 'POST',
        body: { email: 'admin@example.test', password: 'Correct-Horse-Battery-1' }
    });
    const originalTenantInvoices = (await api('/api/invoices')).invoices;
    assert.deepEqual(originalTenantInvoices.map(item => item.id), ['legacy-1']);

    await api('/api/auth/logout', { method: 'POST', body: {} });
    const legacyPassword = 'Legacy-Owner-Password-123';
    const legacySalt = '0123456789abcdef0123456789abcdef';
    tables.facturapro_admin.push({
        id: true,
        username: 'oldadmin',
        salt: legacySalt,
        password_hash: (await scrypt(legacyPassword, legacySalt, 64)).toString('hex')
    });
    tables.facturapro_companies.push({ id: 'legacy-company', name: 'Empresa anterior' });
    tables.facturapro_invoices.push({
        id: 'preserved-legacy-invoice',
        number: 'FAC-OLD',
        empresa_id: 'legacy-company',
        updated_at: '2026-01-01T00:00:00.000Z',
        payload: { id: 'preserved-legacy-invoice', number: 'FAC-OLD' }
    });
    const legacyStatus = await api('/api/auth/status');
    assert.deepEqual(legacyStatus, {
        setupRequired: false,
        migrationRequired: true,
        allowedLoginEmail: '',
        authenticated: false
    });
    await api('/api/auth/migrate', {
        method: 'POST',
        body: {
            username: 'oldadmin',
            email: 'migrated-owner@example.test',
            companyName: 'Empresa anterior actualizada',
            password: legacyPassword
        },
        expected: 200
    });
    assert.deepEqual((await api('/api/invoices')).invoices.map(item => item.id), ['preserved-legacy-invoice']);
    assert.equal(tables.facturapro_companies.find(company => company.id === 'legacy-company').name,
        'Empresa anterior actualizada');
    const repeatedMigration = await api('/api/auth/migrate', {
        method: 'POST',
        body: {
            username: 'oldadmin',
            email: 'migrated-owner@example.test',
            companyName: 'Empresa anterior actualizada',
            password: legacyPassword
        },
        expected: 409
    });
    assert.match(repeatedMigration.error, /ya fue migrada/);
});
