import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const html = readFileSync(new URL('./sistema_de_facturaci_n_comercial_panam_usd_itbms.html', import.meta.url), 'utf8');
const landing = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const inlineScript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0]?.[1];
assert.ok(inlineScript, 'The app must contain its inline script');

test('public landing includes the VENDORS signature linked to its website', () => {
    assert.match(
        landing,
        /<a href="https:\/\/vendedores\.site" target="_blank" rel="noopener noreferrer">BY VENDORS, S\.A\.<\/a>/
    );
});

test('plans module shows the three monthly plans and is reachable from navigation', async () => {
    for (const text of [
        'id="plans-view"',
        'id="tab-btn-plans"',
        'id="team-view"',
        'id="tab-btn-team"',
        'Invitar usuario',
        '/api/team/invitations',
        'Básico',
        '$25',
        '1–3 usuarios',
        'Factura Pro o HSEQ',
        'Correo',
        'Profesional',
        '$50',
        '5–10 usuarios',
        'WhatsApp y correo',
        'Empresarial',
        '$100',
        'Ilimitados (20 o más)',
        'mejoras priorizadas',
        'Prioritario'
    ]) {
        assert.ok(html.includes(text), `Plans module must include "${text}"`);
    }

    const makeElement = () => ({
        classList: {
            hidden: false,
            toggle(className, force) {
                if (className === 'hidden') this.hidden = force;
            },
            add() {},
            remove() {}
        },
        className: ''
    });
    const elements = Object.fromEntries(
        ['home', 'editor', 'history', 'clients', 'reports', 'receivables', 'payments', 'contracts', 'plans', 'team', 'quotations', 'payables']
            .flatMap(name => [[`${name}-view`, makeElement()], [`tab-btn-${name}`, makeElement()]])
    );
    elements['header-print-button'] = makeElement();
    ['app-sidebar', 'app-sidebar-backdrop', 'mejoras-view', 'tab-btn-improvements', 'billing-view', 'tab-btn-billing', 'mobile-view-title', 'client-catalog-form', 'contract-form', 'payable-form', 'provider-form', 'client-new-button'].forEach(id => { elements[id] = makeElement(); });
    [
        'subscription-summary', 'subscription-total', 'subscription-payment-history',
        'subscription-request-list', 'sub-cenit-state', 'sub-cenit-url',
        'sub-cenit-company', 'sub-cenit-token'
    ].forEach(id => { elements[id] = makeElement(); });
    const context = createAppContext(elements, { querySelector() { return null; }, body: { classList: { toggle() {} } } });
    context.lucide = { createIcons() {} };
    context.apiRequest = async () => ({ authenticated: true });
    await vm.runInContext("switchTab('plans')", context);

    assert.equal(elements['plans-view'].classList.hidden, false);
    assert.equal(elements['home-view'].classList.hidden, true);
    assert.match(elements['tab-btn-plans'].className, /bg-emerald-700/);
    assert.equal(elements['header-print-button'].classList.hidden, true);
});

test('tab navigation returns to login when the session is not authorized', async () => {
    const makeElement = () => ({
        classList: {
            hidden: false,
            toggle(className, force) {
                if (className === 'hidden') this.hidden = force;
            },
            add() {},
            remove() {}
        },
        className: ''
    });
    const names = ['home', 'editor', 'history', 'clients', 'reports', 'receivables', 'payments', 'contracts', 'plans', 'team', 'quotations', 'payables'];
    const elements = Object.fromEntries(
        names.flatMap(name => [[`${name}-view`, makeElement()], [`tab-btn-${name}`, makeElement()]])
    );
    for (const id of ['auth-view', 'app-header', 'main-workspace', 'header-print-button', 'mejoras-view', 'tab-btn-improvements', 'billing-view', 'tab-btn-billing']) {
        elements[id] = makeElement();
    }
    const context = createAppContext(elements);
    vm.runInContext("savedInvoices = [{ id: 'private-invoice' }]", context);
    context.apiRequest = async () => ({ authenticated: false });
    context.showAuthView = () => { context.authWasShown = true; };
    context.showToast = (message, type) => { context.toast = { message, type }; };

    await vm.runInContext("switchTab('plans')", context);

    assert.equal(context.authWasShown, true);
    assert.equal(context.toast.type, 'error');
    assert.match(context.toast.message, /Se cerró la sesión/);
    assert.equal(elements['plans-view'].classList.hidden, false);
    assert.equal(vm.runInContext('savedInvoices.length', context), 0);
});

test('system entry opens the login and returns to the clear public landing page', () => {
    assert.doesNotMatch(html, /id="welcome-view"/);
    assert.doesNotMatch(inlineScript, /showWelcomeView|showLoginView|loginScreenRequested/);
    assert.match(inlineScript, /if \(status\.authenticated\) \{\s*await enterApplication\(\);\s*\} else \{\s*showAuthView\(\);\s*\}/);
    assert.match(html, /<a href="\/"[^>]*>[\s\S]*?Volver a FacturaPro/);
});

test('contract invoices expose bill-to guide and selectable payment instructions', () => {
    assert.match(html, /Facturar A \(Guía\)/);
    assert.match(html, /id="contract-payment-method"/);
    assert.match(html, /Configura tus datos transaccionales/);
    assert.match(inlineScript, /paymentMethod: document\.getElementById\('contract-payment-method'\)\.value/);
    assert.match(inlineScript, /document\.getElementById\('contract-payment-method'\)\.value = contract\.paymentMethod \|\| ''/);
});

test('login is not locked to the owner email and accepts invited collaborator emails', () => {
    assert.doesNotMatch(
        html,
        /id="auth-username"[^>]*value="/
    );
    assert.match(
        html,
        /id="auth-migration-email"[^>]*value="Emanuel\.cedeno@vendedores\.site" readonly/
    );
});

test('legacy migration accepts the old username and password without imposing new-password rules', () => {
    const makeElement = () => ({
        classList: {
            toggle() {},
            add() {},
            remove() {}
        },
        value: '',
        type: '',
        textContent: ''
    });
    const ids = [
        'auth-view', 'app-header', 'main-workspace', 'app-sidebar', 'app-sidebar-backdrop', 'auth-title', 'auth-description',
        'auth-submit', 'auth-password-hint', 'auth-password', 'auth-username-group',
        'auth-username', 'auth-username-label', 'auth-password-label', 'auth-setup-token-group', 'auth-setup-token',
        'auth-company-group', 'auth-company-name', 'auth-migration-email-group',
        'auth-migration-email', 'auth-error'
    ];
    const elements = Object.fromEntries(ids.map(id => [id, makeElement()]));
    elements['auth-username'].value = 'Emanuel.cedeno@vendedores.site';
    elements['auth-migration-email'].readOnly = true;
    const context = createAppContext(elements, { body: { classList: { toggle() {} } } });
    context.lucide = { createIcons() {} };
    vm.runInContext("authMode = 'migration'; showAuthView()", context);

    assert.equal(elements['auth-username'].type, 'text');
    assert.equal(elements['auth-username'].value, '');
    assert.equal(elements['auth-username'].readOnly, false);
    assert.equal(elements['auth-migration-email'].value, 'Emanuel.cedeno@vendedores.site');
    assert.equal(elements['auth-migration-email'].readOnly, true);
    assert.equal(elements['auth-password'].minLength, 1);
    assert.equal(elements['auth-password'].autocomplete, 'current-password');

    elements['auth-username'].value = 'admin-anterior';
    vm.runInContext('showAuthView()', context);
    assert.equal(elements['auth-username'].value, 'admin-anterior');
});

test('reports filter by customer and contract and calculate paid, pending, and overdue totals', () => {
    const elements = Object.fromEntries([
        ['report-date-from', { value: '' }],
        ['report-date-to', { value: '' }],
        ['report-status', { value: 'ALL' }],
        ['report-client', { value: 'Cliente A' }],
        ['report-contract', { value: 'contract-a' }],
        ['report-filter-error', {
            textContent: '',
            classList: { toggle() {} }
        }]
    ]);
    const context = createAppContext(elements);
    vm.runInContext(`savedInvoices = [
        { id: 'paid', date: '2025-05-01', status: 'Pagada', client: { name: 'Cliente A' }, automaticContract: { contractId: 'contract-a' }, dueDate: '2025-05-10', totals: { grandTotal: 100, itbms: 7 } },
        { id: 'overdue', date: '2025-05-02', status: 'Pendiente', client: { name: 'Cliente A' }, automaticContract: { contractId: 'contract-a' }, dueDate: '2000-01-01', totals: { grandTotal: 50, itbms: 0 } },
        { id: 'other-contract', date: '2025-05-03', status: 'Pendiente', client: { name: 'Cliente A' }, automaticContract: { contractId: 'contract-b' }, dueDate: '2000-01-01', totals: { grandTotal: 500, itbms: 0 } },
        { id: 'other-client', date: '2025-05-04', status: 'Pendiente', client: { name: 'Cliente B' }, automaticContract: { contractId: 'contract-a' }, dueDate: '2000-01-01', totals: { grandTotal: 500, itbms: 0 } },
        { id: 'void', date: '2025-05-05', status: 'Anulada', client: { name: 'Cliente A' }, automaticContract: { contractId: 'contract-a' }, dueDate: '2000-01-01', totals: { grandTotal: 1000, itbms: 70 } }
    ]`, context);

    assert.deepEqual(
        JSON.parse(vm.runInContext('JSON.stringify(getReportInvoices().map(invoice => invoice.id))', context)),
        ['void', 'overdue', 'paid']
    );
    assert.deepEqual(
        JSON.parse(vm.runInContext('JSON.stringify(getReportMetrics(getReportInvoices()))', context)),
        { total: 150, itbms: 7, paid: 100, pending: 50, overdue: 50 }
    );
});

function createAppContext(elements = {}, documentOverrides = {}) {
    const context = vm.createContext({
        document: {
            addEventListener() {},
            getElementById(id) {
                if (!elements[id]) throw new Error(`Unexpected element lookup: ${id}`);
                return elements[id];
            },
            ...documentOverrides
        },
        window: {}
    });
    vm.runInContext(inlineScript, context);
    return context;
}

test('invoice CSV exports keep all invoice and line fields and resist formulas', () => {
    const context = createAppContext();
    const result = JSON.parse(vm.runInContext(`JSON.stringify(invoiceCsvRows([{
        id: 'inv-1',
        number: 'FAC-1',
        status: 'Pendiente',
        date: '2026-03-01',
        dueDate: '2026-03-10',
        paymentTerms: 'Contado',
        client: { name: '=2+2', ruc: '123', dv: '1', phone: '555', email: 'a@example.test', address: 'Calle 1' },
        items: [{ id: 'line-1', qty: 2, price: 10, description: 'Servicio', itbms: true }],
        discountType: 'none',
        discountValue: 0,
        notes: 'Nota',
        voidReason: 'Factura duplicada',
        paidAt: '',
        auditTrail: [{
            at: '2026-03-01T12:00:00.000Z',
            action: 'voided',
            actor: 'admin@example.test',
            previousStatus: 'Pendiente',
            status: 'Anulada',
            reason: 'Factura duplicada',
            changedFields: ['status', 'voidReason']
        }],
        totals: { exempt: 0, taxable: 20, subtotal: 20, discount: 0, itbms: 1.4, grandTotal: 21.4 },
        updatedAt: '2026-03-01T12:00:00.000Z'
    }]))`, context));

    assert.equal(result.length, 1);
    assert.equal(result[0].length, 31);
    assert.equal(result[0][17], 'Servicio');
    assert.equal(result[0][26], 21.4);
    assert.equal(result[0][28], 'Factura duplicada');
    assert.match(result[0][30], /Factura duplicada/);
    assert.equal(vm.runInContext(`csvCell('=2+2')`, context), `"\'=2+2"`);

    const moduleCsv = JSON.parse(vm.runInContext(`JSON.stringify(buildInvoiceModuleCsv([{
        id: 'inv-1', items: [{ id: 'line-1' }]
    }], [['Total USD', 21.4]]))`, context));
    assert.equal(moduleCsv.rows.length, 2);
    assert.equal(moduleCsv.rows[0][0], 'Resumen');
    assert.equal(moduleCsv.rows[1][0], 'Detalle');
    assert.ok(moduleCsv.rows.every(row => row.length === moduleCsv.headers.length));
});

test('receivables snapshot preserves aging buckets for pending invoices', () => {
    const context = createAppContext({ 'receivables-as-of': { value: '2026-03-01' } });
    vm.runInContext(`savedInvoices = [
        { id: 'today', status: 'Pendiente', dueDate: '2026-03-01', totals: { grandTotal: 10 } },
        { id: '30', status: 'Pendiente', dueDate: '2026-02-15', totals: { grandTotal: 20 } },
        { id: '60', status: 'Pendiente', dueDate: '2026-01-15', totals: { grandTotal: 30 } },
        { id: 'over60', status: 'Pendiente', dueDate: '2025-12-20', totals: { grandTotal: 40 } },
        { id: 'noDate', status: 'Pendiente', dueDate: '', totals: { grandTotal: 50 } },
        { id: 'paid', status: 'Pagada', dueDate: '2025-12-20', totals: { grandTotal: 60 } }
    ]`, context);
    const snapshot = JSON.parse(vm.runInContext('JSON.stringify(getReceivablesSnapshot())', context));

    assert.deepEqual(snapshot.buckets, { current: 10, days1to30: 20, days31to60: 30, over60: 40, noDueDate: 50 });
    assert.equal(snapshot.rows.length, 5);
    assert.equal(snapshot.rows[0].daysLate, 71);
    assert.equal(snapshot.rows.at(-1).daysLate, null);
});

test('contract interval dates handle leap days and distinguish payment statuses', () => {
    const context = createAppContext();
    const snapshot = JSON.parse(vm.runInContext(`JSON.stringify({
        leapDay: addContractDays('2024-02-28', 1),
        annualDate: addContractDays('2025-02-01', 365),
        invalidDate: addContractDays('2025-02-30', 5),
        invalidInterval: addContractDays('2025-02-28', 31),
        invalidAnnualInterval: addContractDays('2025-02-28', 364),
        overdue: getChargeStatus('2025-02-28', '', '2025-03-01'),
        paid: getChargeStatus('2025-02-28', '2025-02-28', '2025-03-01')
    })`, context));

    assert.equal(snapshot.leapDay, '2024-02-29');
    assert.equal(snapshot.annualDate, '2026-02-01');
    assert.equal(snapshot.invalidDate, '');
    assert.equal(snapshot.invalidInterval, '');
    assert.equal(snapshot.invalidAnnualInterval, '');
    assert.equal(snapshot.overdue, 'Vencido');
    assert.equal(snapshot.paid, 'Pagado');
});

test('recurring contract view renders its next period and amount controls', () => {
    const makeElement = () => ({
        children: [],
        classList: { toggle() {} },
        replaceChildren(...children) { this.children = children; },
        append(...children) { this.children.push(...children); },
        appendChild(child) { this.children.push(child); },
        addEventListener() {},
        setAttribute() {}
    });
    const elements = {
        'contract-payments-tbody': makeElement(),
        'contract-month-count': makeElement(),
        'contract-month-expected': makeElement(),
        'contract-month-paid': makeElement(),
        'contract-month-overdue': makeElement(),
        'contract-payments-empty': makeElement()
    };
    const context = createAppContext(elements, { createElement: makeElement });
    const today = vm.runInContext('getTodayISO()', context);
    const dueDate = today;
    vm.runInContext(`savedContracts = [{
        id: 'contract-1',
        clientId: 'client-1',
        clientName: 'Cliente',
        description: 'Soporte',
        billingIntervalDays: 5,
        defaultChargeAmount: 125,
        startDate: '${today}',
        endDate: '',
        collectionStartedAt: '${today}',
        charges: [],
        payments: []
    }]; renderContractPayments('${dueDate.slice(0, 7)}')`, context);

    assert.equal(elements['contract-month-count'].textContent, '1');
    assert.equal(elements['contract-month-expected'].textContent, '$125.00');
    const row = elements['contract-payments-tbody'].children[0];
    assert.equal(row.children[1].textContent, dueDate.split('-').reverse().join('/'));
    assert.equal(row.children[2].children[0].value, '125');
    const actionGroup = row.children[4].children[0];
    assert.equal(actionGroup.children[0].textContent, 'Cambiar monto');
    assert.equal(actionGroup.children[2].textContent, 'Registrar pago');
});

test('contract next charge uses the configured interval after payment', () => {
    const context = createAppContext();
    const snapshot = JSON.parse(vm.runInContext(`JSON.stringify({
        nextDate: getContractNextChargeDate({
            collectionStartedAt: '2025-02-01',
            billingIntervalDays: 5,
            endDate: '',
            charges: [{ dueDate: '2025-02-06', amount: 125, paidAt: '2025-02-08' }]
        }),
        earlyPaymentNextDate: getContractNextChargeDate({
            collectionStartedAt: '2025-02-01',
            billingIntervalDays: 5,
            endDate: '',
            charges: [{ dueDate: '2025-02-06', amount: 125, paidAt: '2025-02-02' }]
        })
    })`, context));

    assert.equal(snapshot.nextDate, '2025-02-13');
    assert.equal(snapshot.earlyPaymentNextDate, '2025-02-11');
});

test('contract invoice counts are grouped by their contract origin', () => {
    const context = createAppContext();
    vm.runInContext(`
        savedInvoices = [
            { id: 'one', automaticContract: { contractId: 'contract-a' } },
            { id: 'two', automaticContract: { contractId: 'contract-a' } },
            { id: 'three', automaticContract: { contractId: 'contract-b' } },
            { id: 'manual' }
        ];
    `, context);
    const counts = JSON.parse(vm.runInContext(
        'JSON.stringify([...getContractInvoiceCounts()])',
        context
    ));

    assert.deepEqual(counts, [['contract-a', 2], ['contract-b', 1]]);
});

test('contract invoice history filters by contract and displays its invoice count', () => {
    const makeElement = () => ({
        children: [],
        classList: { toggle() {} },
        replaceChildren(...children) { this.children = children; },
        appendChild(child) { this.children.push(child); },
        addEventListener() {},
        set innerHTML(value) {
            this.html = value;
            this.lastElementChild = makeElement();
        }
    });
    const elements = {
        'contract-invoice-history-filter': makeElement(),
        'contract-invoice-history-count': makeElement(),
        'contract-invoice-history-tbody': makeElement(),
        'contract-invoice-history-empty': makeElement()
    };
    const context = createAppContext(elements, { createElement: makeElement });
    context.lucide = { createIcons() {} };
    vm.runInContext(`
        savedContracts = [
            { id: 'contract-a', clientId: 'client-a', clientName: 'Cliente A', description: 'Soporte' },
            { id: 'contract-b', clientId: 'client-b', clientName: 'Cliente B', description: 'Consultoría' }
        ];
        savedInvoices = [
            {
                id: 'invoice-1', number: 'FAC-1', date: '2026-03-01', dueDate: '2026-03-05',
                status: 'Pendiente', client: { name: 'Cliente A' }, items: [{ description: 'Soporte' }],
                totals: { grandTotal: 10 },
                automaticContract: { contractId: 'contract-a', dueDate: '2026-03-05', email: { status: 'sent' } }
            },
            {
                id: 'invoice-2', number: 'FAC-2', date: '2026-03-06', dueDate: '2026-03-10',
                status: 'Pendiente', client: { name: 'Cliente A' }, items: [{ description: 'Soporte' }],
                totals: { grandTotal: 10 },
                automaticContract: { contractId: 'contract-a', dueDate: '2026-03-10', email: { status: 'failed' } }
            },
            {
                id: 'invoice-3', number: 'FAC-3', date: '2026-03-06', dueDate: '2026-03-11',
                status: 'Pendiente', client: { name: 'Cliente B' }, items: [{ description: 'Consultoría' }],
                totals: { grandTotal: 20 },
                automaticContract: { contractId: 'contract-b', dueDate: '2026-03-11', email: { status: 'pending' } }
            },
            { id: 'invoice-manual', number: 'FAC-4' }
        ];
    `, context);

    vm.runInContext('renderContractInvoiceHistory()', context);
    assert.equal(elements['contract-invoice-history-tbody'].children.length, 3);
    assert.equal(elements['contract-invoice-history-count'].textContent, '3 de 3 factura(s) de contrato');
    assert.ok(elements['contract-invoice-history-tbody'].children.some(row =>
        /2 factura\(s\) en este contrato/.test(row.html)
    ));

    elements['contract-invoice-history-filter'].value = 'contract-a';
    vm.runInContext('renderContractInvoiceHistory()', context);
    assert.equal(elements['contract-invoice-history-tbody'].children.length, 2);
    assert.equal(elements['contract-invoice-history-count'].textContent, '2 de 3 factura(s) de contrato');
});

test('failed contract email retries refresh the invoice and show the provider reason', async () => {
    const context = createAppContext();
    vm.runInContext(`
        savedInvoices = [{ id: 'invoice-1', automaticContract: { email: { status: 'pending' } } }];
        updateHistoryBadge = () => {};
        renderHistoryTable = () => {};
        renderContractInvoiceHistory = () => {};
        showToast = (message, type) => { window.lastToast = { message, type }; };
    `, context);
    let requestCount = 0;
    context.apiRequest = async url => {
        requestCount++;
        if (url === '/api/invoices/invoice-1/email/retry') {
            throw new Error('Resend rechazó el correo (HTTP 403): domain is not verified.');
        }
        return {
            invoices: [{
                id: 'invoice-1',
                automaticContract: { email: { status: 'failed', error: 'domain is not verified' } }
            }]
        };
    };

    await vm.runInContext("retryInvoiceEmail('invoice-1')", context);
    const result = JSON.parse(vm.runInContext(`JSON.stringify({
        invoice: savedInvoices[0],
        toast: window.lastToast
    })`, context));

    assert.equal(requestCount, 2);
    assert.equal(result.invoice.automaticContract.email.status, 'failed');
    assert.match(result.toast.message, /domain is not verified/);
    assert.equal(result.toast.type, 'error');
});
