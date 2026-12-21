import { createServer } from 'node:http';
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { createDailyBackup } from './backups.mjs';

const scrypt = promisify(scryptCallback);
const root = dirname(fileURLToPath(import.meta.url));
const htmlPath = join(root, 'sistema_de_facturaci_n_comercial_panam_usd_itbms.html');
const publicHtmlPaths = new Map([
    ['/', join(root, 'index.html')],
    ['/index.html', join(root, 'index.html')],
    ['/que-es-facturapro.html', join(root, 'que-es-facturapro.html')],
    ['/sistema_de_facturaci_n_comercial_panam_usd_itbms.html', htmlPath],
    ['/portal-contrato.html', join(root, 'portal-contrato.html')]
]);
const cssPath = join(root, 'tailwind.css');
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
const supabaseUrl = process.env.SUPABASE_URL?.replace(/\/+$/, '');
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;
const sessionDurationMs = 8 * 60 * 60 * 1000;
const configuredSetupToken = process.env.FACTURAPRO_SETUP_TOKEN;
const provisioningToken = process.env.FACTURAPRO_PROVISIONING_TOKEN || '';
const allowedLoginEmails = new Set(
    (process.env.FACTURAPRO_ALLOWED_EMAILS || '')
        .split(',')
        .map(email => email.trim().toLowerCase())
        .filter(Boolean)
);
const platformAdminEmails = new Set(
    (process.env.FACTURAPRO_PLATFORM_EMAILS || 'Emanuel.cedeno@vendedores.site')
        .split(',')
        .map(email => email.trim().toLowerCase())
        .filter(Boolean)
);
const supabaseAuthRedirectUrl = process.env.SUPABASE_AUTH_REDIRECT_URL || '';
const cronSecret = process.env.CRON_SECRET || '';
const resendApiKey = process.env.RESEND_API_KEY || '';
const resendFromEmail = process.env.RESEND_FROM_EMAIL || '';
const resendConfigured = Boolean(resendApiKey && resendFromEmail);
const setupToken = configuredSetupToken || '';
let setupTokenExpiresAt = process.env.VERCEL === '1' && configuredSetupToken
    ? Number.POSITIVE_INFINITY
    : 0;
let setupTokenUsed = false;
let contractAutomationTimer = null;
let contractAutomationRun = null;
let backupTimer = null;
const achPaymentMethod = 'Transferencia Bancaria (ACH)';
const defaultPaymentDetails = Object.fromEntries([
    'Contado',
    achPaymentMethod,
    'Yappy Comercial',
    'Efectivo',
    'Tarjeta de Crédito / Débito',
    'Crédito 15 días',
    'Crédito 30 días'
].map(method => [method, '']));

if (process.env.VERCEL !== '1' && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('FacturaPro es local y solo puede escuchar en localhost, 127.0.0.1 o ::1.');
}
if (configuredSetupToken && configuredSetupToken.length < 32) {
    throw new Error('FACTURAPRO_SETUP_TOKEN debe tener al menos 32 caracteres.');
}
if (!supabaseUrl || !supabaseServiceRoleKey) {
    throw new Error('Configura SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en el archivo .env.');
}
const supabaseOrigin = new URL(supabaseUrl);
if (supabaseOrigin.protocol !== 'https:' &&
    !['localhost', '127.0.0.1', '::1'].includes(supabaseOrigin.hostname)) {
    throw new Error('SUPABASE_URL debe usar HTTPS.');
}

const defaultIssuer = {
    name: 'Vendors, S.A.',
    ruc: '',
    dv: '',
    phone: '',
    email: 'soporte@vendedores.site',
    address: 'Ciudad de Panamá, Panamá',
    achDetails: '',
    paymentDetails: defaultPaymentDetails
};

function jsonResponse(response, status, data, headers = {}) {
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers
    });
    response.end(JSON.stringify(data));
}

function readCookies(request) {
    return Object.fromEntries((request.headers.cookie || '').split(';').map(part => {
        const index = part.indexOf('=');
        return index < 0 ? ['', ''] : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())];
    }).filter(([key]) => key));
}

async function getLegacySession(request) {
    const token = readCookies(request).facturapro_session;
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const rows = await supabaseRequest(
        'facturapro_sessions',
        `select=token_hash,expires_at&token_hash=eq.${tokenHash}&limit=1`
    );
    const session = rows[0];
    if (!session) return null;
    if (!Number.isFinite(Date.parse(session.expires_at)) || Date.parse(session.expires_at) <= Date.now()) {
        await deleteSession(tokenHash);
        return null;
    }
    return { tokenHash };
}

function authCookie(name, value, maxAge, secure) {
    return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function clearAuthCookies(response, secure) {
    response.setHeader('Set-Cookie', [
        authCookie('facturapro_access', '', 0, secure),
        authCookie('facturapro_refresh', '', 0, secure),
        sessionCookie('', 0, secure)
    ]);
}

function setAuthCookies(response, auth, secure) {
    const expiresIn = Math.max(60, Math.min(Number(auth.expires_in) || 3600, 3600));
    response.setHeader('Set-Cookie', [
        authCookie('facturapro_access', auth.access_token, expiresIn, secure),
        authCookie('facturapro_refresh', auth.refresh_token, 60 * 60 * 24 * 30, secure),
        sessionCookie('', 0, secure)
    ]);
}

async function authRequest(path, { method = 'GET', body, accessToken, admin = false } = {}) {
    if (!supabaseAnonKey) {
        const error = new Error('Configura SUPABASE_ANON_KEY para habilitar la autenticación y RLS multiempresa.');
        error.status = 503;
        throw error;
    }
    const apiKey = admin ? supabaseServiceRoleKey : supabaseAnonKey;
    const response = await fetch(`${supabaseUrl}/auth/v1/${path}`, {
        method,
        headers: {
            apikey: apiKey,
            Authorization: `Bearer ${admin ? supabaseServiceRoleKey : accessToken || supabaseAnonKey}`,
            'Content-Type': 'application/json'
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    const result = text ? JSON.parse(text) : null;
    if (!response.ok) {
        const error = new Error(result?.msg || result?.message || result?.error_description ||
            'No se pudo completar la operación de autenticación.');
        error.status = response.status;
        throw error;
    }
    return result;
}

async function getSupabaseSession(request, response) {
    const cookies = readCookies(request);
    let accessToken = cookies.facturapro_access;
    let refreshToken = cookies.facturapro_refresh;
    if (!accessToken || !refreshToken) return null;

    let user;
    try {
        user = await authRequest('user', { accessToken });
    } catch (error) {
        if (error.status !== 401) throw error;
        try {
            const refreshed = await authRequest('token?grant_type=refresh_token', {
                method: 'POST',
                body: { refresh_token: refreshToken }
            });
            accessToken = refreshed.access_token;
            refreshToken = refreshed.refresh_token;
            setAuthCookies(response, refreshed, isSecureRequest(request));
            user = refreshed.user;
        } catch (refreshError) {
            if (refreshError.status !== 400 && refreshError.status !== 401) throw refreshError;
            clearAuthCookies(response, isSecureRequest(request));
            return null;
        }
    }

    if (!user?.id) {
        clearAuthCookies(response, isSecureRequest(request));
        return null;
    }
    const memberships = await supabaseRequest(
        'facturapro_memberships',
        `select=empresa_id,email,role&user_id=eq.${encodeURIComponent(user.id)}&limit=2`,
        { accessToken }
    );
    if (!memberships.length) {
        clearAuthCookies(response, isSecureRequest(request));
        return null;
    }
    if (memberships.length !== 1) {
        clearAuthCookies(response, isSecureRequest(request));
        return null;
    }
    const companies = await supabaseRequest(
        'facturapro_companies',
        `select=plan&id=eq.${encodeURIComponent(memberships[0].empresa_id)}&limit=1`,
        { accessToken }
    );
    if (!companies.length) {
        clearAuthCookies(response, isSecureRequest(request));
        return null;
    }
    return {
        accessToken,
        refreshToken,
        userId: user.id,
        email: user.email,
        companyId: memberships[0].empresa_id,
        role: memberships[0].role,
        plan: companies[0].plan
    };
}

function isAllowedLoginEmail(email) {
    if (allowedLoginEmails.size === 0) return true;
    return typeof email === 'string' &&
        allowedLoginEmails.has(email.trim().toLowerCase());
}

function isSecureRequest(request) {
    if (request.socket?.encrypted) return true;
    const forwardedProtocol = request.headers['x-forwarded-proto']?.split(',')[0].trim().toLowerCase();
    const loopbackPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket?.remoteAddress);
    return forwardedProtocol === 'https' && (loopbackPeer || process.env.VERCEL === '1');
}

function sessionCookie(token, maxAge, secure) {
    return `facturapro_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function checkOrigin(request) {
    const origin = request.headers.origin;
    if (origin && new URL(origin).host !== request.headers.host) {
        const error = new Error('Origen de solicitud no permitido.');
        error.status = 403;
        throw error;
    }
}

async function readJson(request) {
    let body = '';
    for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 1024 * 1024) {
            const error = new Error('La solicitud supera el tamaño permitido.');
            error.status = 413;
            throw error;
        }
    }
    try {
        return body ? JSON.parse(body) : {};
    } catch {
        const error = new Error('El cuerpo de la solicitud no es JSON válido.');
        error.status = 400;
        throw error;
    }
}

function validateIssuer(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        const error = new Error('La configuración de la empresa no es válida.');
        error.status = 400;
        throw error;
    }
    const issuer = {};
    for (const key of Object.keys(defaultIssuer)) {
        if (key === 'achDetails' || key === 'paymentDetails') continue;
        const value = input[key] ?? '';
        if (typeof value !== 'string' || value.length > 500) {
            const error = new Error('Un campo de la empresa no es válido.');
            error.status = 400;
            throw error;
        }
        issuer[key] = value.trim();
    }
    if (input.paymentDetails !== undefined &&
        (!input.paymentDetails || typeof input.paymentDetails !== 'object' || Array.isArray(input.paymentDetails))) {
        const error = new Error('La configuración de métodos de pago no es válida.');
        error.status = 400;
        throw error;
    }
    issuer.paymentDetails = {};
    for (const method of Object.keys(defaultPaymentDetails)) {
        const value = input.paymentDetails?.[method] ?? (method === achPaymentMethod ? input.achDetails ?? '' : '');
        if (typeof value !== 'string' || value.length > 500) {
            const error = new Error('Las instrucciones de un método de pago no son válidas.');
            error.status = 400;
            throw error;
        }
        issuer.paymentDetails[method] = value.trim();
    }
    issuer.achDetails = issuer.paymentDetails[achPaymentMethod];
    return issuer;
}

function validateInvoice(input) {
    const fail = message => {
        const error = new Error(message);
        error.status = 400;
        throw error;
    };
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Los datos de la factura no son válidos.');
    const number = typeof input.number === 'string' ? input.number.trim() : '';
    if (!number || number.length > 100) fail('Ingresa un número de factura de hasta 100 caracteres.');
    if (!['Pendiente', 'Pagada', 'Anulada'].includes(input.status)) fail('El estado de la factura no es válido.');
    const dateField = (value, label) => {
        if (value === undefined || value === null || value === '') return '';
        if (typeof value !== 'string' || value.length > 30) fail(`La fecha de ${label} no es válida.`);
        const date = value.slice(0, 10);
        const timestamp = Date.parse(`${date}T00:00:00Z`);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(timestamp) ||
            new Date(timestamp).toISOString().slice(0, 10) !== date) {
            fail(`La fecha de ${label} no es válida.`);
        }
        return date;
    };
    const date = dateField(input.date, 'emisión');
    const dueDate = dateField(input.dueDate, 'vencimiento');
    const paidAt = dateField(input.paidAt, 'pago');
    if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 200) fail('La factura debe tener entre 1 y 200 líneas.');
    const items = input.items.map(item => {
        if (!item || typeof item !== 'object' || typeof item.description !== 'string' ||
            item.description.length > 1000 || typeof item.itbms !== 'boolean') {
            fail('Una línea de la factura no es válida.');
        }
        const qty = Number(item.qty);
        const price = Number(item.price);
        if (!Number.isFinite(qty) || qty <= 0 || qty > 1_000_000_000 ||
            !Number.isFinite(price) || price < 0 || price > 1_000_000_000) {
            fail('Las cantidades deben ser mayores que cero y los precios números válidos no negativos.');
        }
        if (!item.description.trim()) fail('Cada línea de la factura necesita una descripción.');
        return {
            id: String(item.id ?? randomBytes(8).toString('hex')).slice(0, 100),
            qty,
            price,
            description: item.description,
            itbms: item.itbms
        };
    });
    const clientInput = input.client || {};
    const client = {};
    for (const key of ['name', 'ruc', 'dv', 'phone', 'email', 'address']) {
        const value = clientInput[key] ?? '';
        if (typeof value !== 'string' || value.length > 1000) fail('Los datos del cliente no son válidos.');
        client[key] = value;
    }
    if (!client.name.trim()) fail('Indica el cliente de la factura.');
    if (!['none', 'percent', 'fixed'].includes(input.discountType)) fail('El tipo de descuento no es válido.');
    const discountType = input.discountType;
    const discountValue = Number(input.discountValue ?? 0);
    if (!Number.isFinite(discountValue) || discountValue < 0 || discountValue > 1_000_000_000) {
        fail('El descuento no es válido.');
    }
    const rawExempt = items.filter(item => !item.itbms).reduce((sum, item) => sum + item.qty * item.price, 0);
    const rawTaxable = items.filter(item => item.itbms).reduce((sum, item) => sum + item.qty * item.price, 0);
    const subtotal = rawExempt + rawTaxable;
    const discount = discountType === 'percent'
        ? subtotal * Math.min(100, discountValue) / 100
        : discountType === 'fixed' ? Math.min(subtotal, discountValue) : 0;
    const taxable = subtotal ? rawTaxable - discount * rawTaxable / subtotal : 0;
    const exempt = subtotal ? rawExempt - discount * rawExempt / subtotal : 0;
    const itbms = taxable * 0.07;

    if (input.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200)) {
        fail('El título de la factura debe ser texto de hasta 200 caracteres.');
    }
    const paymentMethod = input.paymentMethod ?? (
        typeof input.paymentTerms === 'string' && Object.hasOwn(defaultPaymentDetails, input.paymentTerms)
            ? input.paymentTerms
            : ''
    );
    if (typeof paymentMethod !== 'string' ||
        (paymentMethod && !Object.hasOwn(defaultPaymentDetails, paymentMethod))) {
        fail('El método de pago de la factura no es válido.');
    }
    if (input.voidReason !== undefined &&
        (typeof input.voidReason !== 'string' || input.voidReason.length > 500)) {
        fail('El motivo de anulación debe tener hasta 500 caracteres.');
    }
    return {
        id: typeof input.id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(input.id)
            ? input.id
            : randomBytes(16).toString('hex'),
        number,
        title: typeof input.title === 'string' ? input.title.trim().slice(0, 200) : '',
        status: input.status,
        date,
        dueDate,
        paymentTerms: typeof input.paymentTerms === 'string' ? input.paymentTerms.slice(0, 200) : 'Contado',
        paymentMethod,
        voidReason: typeof input.voidReason === 'string' ? input.voidReason.trim() : '',
        paidAt,
        client,
        items,
        discountType,
        discountValue,
        notes: typeof input.notes === 'string' ? input.notes.slice(0, 5000) : '',
        totals: {
            exempt: rawExempt,
            taxable: rawTaxable,
            subtotal,
            discount,
            itbms,
            grandTotal: exempt + taxable + itbms
        },
        updatedAt: new Date().toISOString()
    };
}

function getInvoicePaymentMethod(invoice) {
    const method = invoice.paymentMethod || invoice.paymentTerms;
    return Object.hasOwn(defaultPaymentDetails, method) ? method : '';
}

function addInvoiceAuditEntry(invoice, { action, actor, previousStatus = '', reason = '', changedFields = [] }) {
    const auditTrail = Array.isArray(invoice.auditTrail) ? invoice.auditTrail.slice(-99) : [];
    auditTrail.push({
        at: new Date().toISOString(),
        actor: actor || 'system',
        action,
        previousStatus,
        status: invoice.status,
        reason,
        changedFields
    });
    return { ...invoice, auditTrail };
}

function getChangedInvoiceFields(previous, next) {
    const fields = [
        'number', 'status', 'date', 'dueDate', 'paymentTerms', 'paymentMethod',
        'voidReason', 'client', 'items', 'discountType', 'discountValue', 'notes'
    ];
    return fields.filter(field => JSON.stringify(previous[field] ?? null) !==
        JSON.stringify(next[field] ?? null));
}

function auditInvoiceChange(previous, next, session, reason = '') {
    const changedFields = getChangedInvoiceFields(previous, next);
    if (!changedFields.length) return { ...next, auditTrail: previous.auditTrail || [] };
    const action = next.status === 'Anulada' && previous.status !== 'Anulada'
        ? 'voided'
        : next.status === 'Pagada' && previous.status !== 'Pagada'
            ? 'payment_registered'
            : next.status !== previous.status
                ? 'status_changed'
                : 'updated';
    return addInvoiceAuditEntry(
        { ...next, auditTrail: previous.auditTrail || [] },
        {
            action,
            actor: session.email,
            previousStatus: previous.status,
            reason,
            changedFields
        }
    );
}

function validateProviders(input) {
    const fail = (message) => { const error = new Error(message); error.status = 400; throw error; };
    if (!Array.isArray(input) || input.length > 2000) fail('La lista de proveedores no es válida.');
    const ids = new Set();
    return input.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) fail('Un proveedor no es válido.');
        const id = typeof item.id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(item.id) ? item.id : randomBytes(12).toString('hex');
        if (ids.has(id)) fail('Hay proveedores duplicados.');
        ids.add(id);
        const name = typeof item.name === 'string' ? item.name.trim().slice(0, 200) : '';
        if (!name) fail('Cada proveedor necesita un nombre.');
        return {
            id,
            name,
            account: typeof item.account === 'string' ? item.account.trim().slice(0, 200) : '',
            installments: Array.isArray(item.installments)
                ? item.installments.slice(0, 120).map((installment, index) => {
                    const dueDate = typeof installment?.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(installment.dueDate) ? installment.dueDate : '';
                    const installmentAmount = Number(installment?.amount);
                    if (!dueDate || !Number.isFinite(installmentAmount) || installmentAmount <= 0 || installmentAmount > 1_000_000_000) {
                        fail('Una cuota del pago no es válida.');
                    }
                    const installmentPaidAt = typeof installment?.paidAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(installment.paidAt) ? installment.paidAt : '';
                    return { index, dueDate, amount: Math.round(installmentAmount * 100) / 100, paidAt: installmentPaidAt };
                })
                : [],
            location: typeof item.location === 'string' ? item.location.trim().slice(0, 200) : '',
            notes: typeof item.notes === 'string' ? item.notes.trim().slice(0, 500) : '',
            createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString()
        };
    });
}

function validatePayables(input) {
    const fail = (message) => { const error = new Error(message); error.status = 400; throw error; };
    if (!Array.isArray(input) || input.length > 5000) fail('La lista de cuentas por pagar no es válida.');
    const ids = new Set();
    return input.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) fail('Un pago registrado no es válido.');
        const id = typeof item.id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(item.id) ? item.id : randomBytes(12).toString('hex');
        if (ids.has(id)) fail('Hay pagos duplicados en la lista.');
        ids.add(id);
        const provider = typeof item.provider === 'string' ? item.provider.trim().slice(0, 200) : '';
        const concept = typeof item.concept === 'string' ? item.concept.trim().slice(0, 300) : '';
        const amount = Number(item.amount);
        if (!provider || !concept || !Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000) {
            fail('Cada pago necesita proveedor, concepto y un monto válido.');
        }
        const dueDate = typeof item.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.dueDate) ? item.dueDate : '';
        const status = ['Pendiente', 'Pagada', 'Anulada'].includes(item.status) ? item.status : 'Pendiente';
        const paidAt = status === 'Pagada' && typeof item.paidAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item.paidAt) ? item.paidAt : '';
        let attachment = null;
        if (item.attachment && typeof item.attachment === 'object') {
            const fileName = typeof item.attachment.fileName === 'string' ? item.attachment.fileName.slice(0, 255) : '';
            const contentType = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(item.attachment.contentType) ? item.attachment.contentType : '';
            const contentBase64 = typeof item.attachment.contentBase64 === 'string' ? item.attachment.contentBase64 : '';
            if (!fileName || !contentType || !contentBase64 || Buffer.byteLength(contentBase64, 'base64') > 1_500_000) {
                fail('El adjunto de un pago no es válido (máximo 1.5 MB).');
            }
            attachment = { fileName, contentType, contentBase64 };
        }
        return {
            attachment,
            id,
            provider,
            concept,
            amount: Math.round(amount * 100) / 100,
            dueDate,
            method: typeof item.method === 'string' ? item.method.trim().slice(0, 100) : '',
            notes: typeof item.notes === 'string' ? item.notes.trim().slice(0, 500) : '',
            account: typeof item.account === 'string' ? item.account.trim().slice(0, 200) : '',
            location: typeof item.location === 'string' ? item.location.trim().slice(0, 200) : '',
            instructions: typeof item.instructions === 'string' ? item.instructions.trim().slice(0, 500) : '',
            status,
            paidAt,
            createdAt: typeof item.createdAt === 'string' ? item.createdAt : new Date().toISOString()
        };
    });
}

function validateClients(input) {
    const fail = message => {
        const error = new Error(message);
        error.status = 400;
        throw error;
    };
    if (!Array.isArray(input) || input.length > 5000) {
        fail('El catálogo de clientes no es válido.');
    }

    const ids = new Set();
    return input.map(client => {
        if (!client || typeof client !== 'object' || Array.isArray(client)) {
            fail('Los datos de un cliente no son válidos.');
        }
        const id = typeof client.id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(client.id)
            ? client.id
            : randomBytes(16).toString('hex');
        if (ids.has(id)) fail('El catálogo contiene clientes duplicados.');
        ids.add(id);

        const normalized = { id };
        for (const [key, maxLength] of Object.entries({
            name: 200,
            ruc: 100,
            dv: 10,
            phone: 100,
            email: 254,
            address: 500
        })) {
            const value = client[key] ?? '';
            if (typeof value !== 'string' || value.length > maxLength) {
                fail('Un campo del cliente excede el formato permitido.');
            }
            normalized[key] = value.trim();
        }
        if (!normalized.name) fail('El nombre del cliente es obligatorio.');
        if (normalized.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized.email)) {
            fail('El correo electrónico del cliente no es válido.');
        }
        return normalized;
    });
}

function validateContractId(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) {
        const error = new Error('El identificador del contrato no es válido.');
        error.status = 400;
        throw error;
    }
    return id;
}

function isValidContractMonth(value) {
    if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return false;
    const year = Number(value.slice(0, 4));
    return year >= 1900 && year <= 9999;
}

function validateContractMonth(value, label) {
    if (!isValidContractMonth(value)) {
        const error = new Error(`El mes de ${label} no es válido.`);
        error.status = 400;
        throw error;
    }
    return value;
}

function getCurrentPanamaDate() {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Panama',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date());
    const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${value.year}-${value.month}-${value.day}`;
}

function addContractDays(date, days) {
    const value = new Date(`${date}T00:00:00Z`);
    value.setUTCDate(value.getUTCDate() + days);
    return value.toISOString().slice(0, 10);
}

function isValidContractBillingInterval(days) {
    return Number.isInteger(days) && ((days >= 1 && days <= 30) || days === 365);
}

function validateContractPaymentDate(value) {
    if (!isValidContractPaymentDate(value)) {
        const error = new Error('La fecha de pago no es válida.');
        error.status = 400;
        throw error;
    }
    return value;
}

function getLastContractMonthDate(month) {
    if (!isValidContractMonth(month)) return '';
    const [year, monthNumber] = month.split('-').map(Number);
    return new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
}

function getContractStartDate(contract) {
    return contract.startDate ||
        (isValidContractMonth(contract.startMonth) ? `${contract.startMonth}-01` : '');
}

function getContractEndDate(contract) {
    return contract.endDate || getLastContractMonthDate(contract.endMonth);
}

function getContractActivationDate(contract) {
    const value = typeof contract.collectionStartedAt === 'string'
        ? contract.collectionStartedAt.slice(0, 10)
        : '';
    return isValidContractPaymentDate(value) ? value : '';
}

function isValidContractPaymentDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const timestamp = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function validateContract(input, client, existing = null) {
    const fail = message => {
        const error = new Error(message);
        error.status = 400;
        throw error;
    };
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        fail('Los datos del contrato no son válidos.');
    }
    const clientId = validateClientId(input.clientId);
    if (!client && existing?.clientId !== clientId) {
        fail('Selecciona un cliente guardado en el catálogo.');
    }
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    if (!description || description.length > 200) {
        fail('El concepto del contrato es obligatorio y no debe exceder 200 caracteres.');
    }
    if (input.startDate === undefined && input.startMonth !== undefined &&
        !isValidContractMonth(input.startMonth)) {
        fail('La fecha de inicio del contrato no es válida.');
    }
    const startDate = input.startDate === undefined
        ? (isValidContractMonth(input.startMonth)
            ? `${input.startMonth}-01`
            : existing?.startDate || (existing?.startMonth ? `${existing.startMonth}-01` : ''))
        : input.startDate;
    if (!isValidContractPaymentDate(startDate)) fail('La fecha de inicio del contrato no es válida.');
    const hasEndDate = input.endDate !== undefined && input.endDate !== null && input.endDate !== '';
    if (hasEndDate && typeof input.endDate !== 'string') {
        fail('La fecha de finalización del contrato no es válida.');
    }
    if (input.endDate === undefined && input.endMonth !== undefined &&
        input.endMonth !== '' && !isValidContractMonth(input.endMonth)) {
        fail('La fecha de finalización del contrato no es válida.');
    }
    const endDate = input.endDate === undefined
        ? (input.endMonth === ''
            ? ''
            : getLastContractMonthDate(input.endMonth) || existing?.endDate || getLastContractMonthDate(existing?.endMonth))
        : hasEndDate ? input.endDate : '';
    if (endDate && !isValidContractPaymentDate(endDate)) fail('La fecha de finalización del contrato no es válida.');
    if (endDate && endDate < startDate) fail('La fecha de finalización no puede preceder al inicio.');
    const intervalInput = input.billingIntervalDays ?? existing?.billingIntervalDays ?? 30;
    const billingIntervalDays = Number(intervalInput);
    if (!isValidContractBillingInterval(billingIntervalDays)) {
        fail('El intervalo de cobro debe estar entre 1 y 30 días, o ser de 365 días para el plan anual.');
    }
    if (getContractActivationDate(existing || {}) &&
        billingIntervalDays !== Number(existing.billingIntervalDays || 30)) {
        fail('No se puede cambiar el intervalo de cobro después de iniciar el seguimiento.');
    }
    let defaultChargeAmount = existing?.defaultChargeAmount ?? existing?.monthlyAmount ?? null;
    if (Object.hasOwn(input, 'defaultChargeAmount')) {
        const rawAmount = input.defaultChargeAmount;
        const amount = typeof rawAmount === 'number' ||
            (typeof rawAmount === 'string' && rawAmount.trim() !== '')
            ? Number(rawAmount)
            : Number.NaN;
        const roundedAmount = Math.round(amount * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000 ||
            Math.abs(amount - roundedAmount) > 1e-8) {
            fail('El monto del plan debe ser mayor que cero y tener hasta dos decimales.');
        }
        defaultChargeAmount = roundedAmount;
    }
    let monthlyAmount = existing?.monthlyAmount ?? null;
    if (Object.hasOwn(input, 'monthlyAmount')) {
        if (input.monthlyAmount === null || input.monthlyAmount === '') {
            monthlyAmount = null;
        } else {
            const amount = Number(input.monthlyAmount);
            const rounded = Math.round(amount * 100) / 100;
            if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000 ||
                Math.abs(amount - rounded) > 1e-8) {
                fail('El monto de referencia debe ser válido y tener hasta dos decimales.');
            }
            monthlyAmount = rounded;
        }
    }
    if (defaultChargeAmount === null && monthlyAmount !== null) {
        defaultChargeAmount = monthlyAmount;
    }
    if (!existing && defaultChargeAmount === null) {
        fail('Define el monto por período del plan.');
    }
    const generateInvoices = Object.hasOwn(input, 'generateInvoices')
        ? input.generateInvoices
        : existing?.generateInvoices ?? false;
    const sendInvoiceEmail = Object.hasOwn(input, 'sendInvoiceEmail')
        ? input.sendInvoiceEmail
        : existing?.sendInvoiceEmail ?? false;
    const billItbms = Object.hasOwn(input, 'billItbms')
        ? input.billItbms
        : existing?.billItbms ?? true;
    if (typeof generateInvoices !== 'boolean' || typeof sendInvoiceEmail !== 'boolean' ||
        typeof billItbms !== 'boolean') {
        fail('Las opciones de automatización del contrato no son válidas.');
    }
    if (sendInvoiceEmail && !generateInvoices) {
        fail('Activa la generación automática de facturas antes de habilitar el envío por correo.');
    }
    const paymentMethod = input.paymentMethod ?? existing?.paymentMethod ?? '';
    if (typeof paymentMethod !== 'string' ||
        (paymentMethod && !Object.hasOwn(defaultPaymentDetails, paymentMethod))) {
        fail('El método de pago del contrato no es válido.');
    }
    const invoiceTitle = input.invoiceTitle ?? existing?.invoiceTitle ?? '';
    if (typeof invoiceTitle !== 'string' || invoiceTitle.length > 200) {
        fail('El título de la factura debe ser texto de hasta 200 caracteres.');
    }
    const notes = input.notes ?? '';
    const signerName = input.signerName ?? existing?.signerName ?? '';
    if (typeof signerName !== 'string' || signerName.length > 120) {
        fail('El nombre del emisor que firma debe ser texto de hasta 120 caracteres.');
    }
    if (typeof notes !== 'string' || notes.length > 1000) {
        fail('Las notas del contrato exceden el formato permitido.');
    }
    const id = input.id === undefined || input.id === ''
        ? randomBytes(16).toString('hex')
        : validateContractId(input.id);
    const now = new Date().toISOString();
    return {
        id,
        clientId,
        clientName: client?.name || existing.clientName,
        clientRuc: client?.ruc ?? existing?.clientRuc ?? '',
        clientDv: client?.dv ?? existing?.clientDv ?? '',
        clientPhone: client?.phone ?? existing?.clientPhone ?? '',
        clientEmail: client?.email ?? existing?.clientEmail ?? '',
        clientAddress: client?.address ?? existing?.clientAddress ?? '',
        description,
        invoiceTitle: invoiceTitle.trim(),
        defaultChargeAmount,
        generateInvoices,
        sendInvoiceEmail,
        billItbms,
        paymentMethod,
        monthlyAmount,
        dueDay: existing?.dueDay || 1,
        startDate,
        endDate,
        startMonth: startDate.slice(0, 7),
        endMonth: endDate ? endDate.slice(0, 7) : '',
        billingIntervalDays,
        collectionStartedAt: getContractActivationDate(existing || {}),
        notes: notes.trim(),
        signerName: typeof signerName === 'string' ? signerName.trim() : '',
        createdAt: existing?.createdAt || now,
        updatedAt: now
    };
}

async function supabaseRequest(table, query = '', options = {}) {
    const url = `${supabaseUrl}/rest/v1/${table}${query ? `?${query}` : ''}`;
    const accessToken = options.accessToken;
    const response = await fetch(url, {
        method: options.method || 'GET',
        headers: {
            apikey: accessToken ? supabaseAnonKey : supabaseServiceRoleKey,
            Authorization: `Bearer ${accessToken || supabaseServiceRoleKey}`,
            'Content-Type': 'application/json',
            ...(options.prefer ? { Prefer: options.prefer } : {}),
            ...(options.range ? { Range: options.range, 'Range-Unit': 'items' } : {})
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
    });
    const text = await response.text();
    if (!response.ok) {
        let providerCode = '';
        try {
            const providerError = JSON.parse(text);
            if (typeof providerError?.code === 'string') providerCode = providerError.code;
        } catch (parseError) {
            if (!(parseError instanceof SyntaxError)) throw parseError;
        }
        console.error(
            `Supabase request failed (${response.status}${providerCode ? ` ${providerCode}` : ''}) ` +
            `for ${options.method || 'GET'} ${table}.`
        );
        const missingContractInvoiceSchema =
            table === 'rpc/facturapro_next_contract_invoice_number' &&
            (response.status === 404 || ['PGRST202', '42883', '42P01'].includes(providerCode));
        const error = new Error(missingContractInvoiceSchema
            ? 'Supabase no reconoce la función de correlativos de contrato. Ejecuta el archivo supabase/schema.sql actualizado en el SQL Editor de Supabase y vuelve a intentar.'
            : 'No se pudo completar la operación en Supabase.');
        error.status = 503;
        throw error;
    }
    return text ? JSON.parse(text) : [];
}

function validateCompanyId(companyId) {
    if (typeof companyId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(companyId)) {
        throw new Error('El identificador de empresa de la sesión no es válido.');
    }
    return companyId;
}

async function companyRequest(session, table, query = '', options = {}) {
    const companyId = validateCompanyId(session.companyId);
    const companyFilter = `empresa_id=eq.${encodeURIComponent(companyId)}`;
    const scopedQuery = options.method === 'POST'
        ? query
        : query ? `${query}&${companyFilter}` : companyFilter;
    const body = options.body;
    const scopedBody = body === undefined ? undefined
        : Array.isArray(body) ? body.map(row => ({ ...row, empresa_id: companyId }))
            : { ...body, empresa_id: companyId };
    return supabaseRequest(table, scopedQuery, {
        ...options,
        body: scopedBody,
        ...(session.system ? {} : { accessToken: session.accessToken })
    });
}

async function createSupabaseCompany(name, plan = 'basic') {
    if (!['basic', 'professional', 'enterprise'].includes(plan)) {
        const error = new Error('El plan de empresa no es válido.');
        error.status = 400;
        throw error;
    }
    const id = randomBytes(16).toString('hex');
    await supabaseRequest('facturapro_companies', '', {
        method: 'POST',
        prefer: 'return=minimal',
        body: { id, name, plan }
    });
    return id;
}

async function addCompanyMembership(userId, companyId, email, role = 'owner') {
    await supabaseRequest('facturapro_memberships', 'on_conflict=user_id,empresa_id', {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=minimal',
        body: { user_id: userId, empresa_id: companyId, email, role }
    });
}

async function createSupabaseAuthUser(email, password) {
    return authRequest('admin/users', {
        method: 'POST',
        admin: true,
        body: { email, password, email_confirm: true }
    });
}

async function deleteSupabaseAuthUser(userId) {
    await authRequest(`admin/users/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        admin: true
    });
}

async function inviteSupabaseAuthUser(email, fallbackOrigin = '') {
    const redirectTarget = supabaseAuthRedirectUrl
        || (fallbackOrigin ? `${String(fallbackOrigin).replace(/\/+$/, '')}/` : '');
    if (!redirectTarget) {
        const error = new Error('Configura SUPABASE_AUTH_REDIRECT_URL con la URL permitida de la aplicación para enviar invitaciones.');
        error.status = 503;
        throw error;
    }
    const redirectUrl = new URL(redirectTarget);
    if (redirectUrl.protocol !== 'https:' &&
        !['localhost', '127.0.0.1', '::1'].includes(redirectUrl.hostname)) {
        throw new Error('SUPABASE_AUTH_REDIRECT_URL debe usar HTTPS.');
    }
    return authRequest(`invite?redirect_to=${encodeURIComponent(redirectUrl.toString())}`, {
        method: 'POST',
        admin: true,
        body: { email }
    });
}

async function deleteCompany(companyId) {
    await supabaseRequest('facturapro_companies', `id=eq.${encodeURIComponent(companyId)}`, {
        method: 'DELETE',
        prefer: 'return=minimal'
    });
}

async function authenticateSupabaseUser(email, password) {
    return authRequest('token?grant_type=password', {
        method: 'POST',
        body: { email, password }
    });
}

async function getAdmin() {
    const rows = await supabaseRequest(
        'facturapro_admin',
        'select=id,username,salt,password_hash&id=eq.true&limit=1'
    );
    return rows[0] || null;
}

async function getIssuer(session) {
    const rows = await companyRequest(
        session,
        'facturapro_settings',
        `select=value&key=eq.${encodeURIComponent('issuer')}&limit=1`
    );
    const stored = rows[0]?.value;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return defaultIssuer;
    const storedPaymentDetails = stored.paymentDetails && typeof stored.paymentDetails === 'object' &&
        !Array.isArray(stored.paymentDetails) ? stored.paymentDetails : {};
    const paymentDetails = Object.fromEntries(Object.keys(defaultPaymentDetails).map(method => [
        method,
        typeof storedPaymentDetails[method] === 'string' ? storedPaymentDetails[method] : ''
    ]));
    paymentDetails[achPaymentMethod] ||= typeof stored.achDetails === 'string' ? stored.achDetails : '';
    return {
        ...defaultIssuer,
        ...stored,
        achDetails: paymentDetails[achPaymentMethod],
        paymentDetails
    };
}

async function saveIssuer(session, issuer) {
    await companyRequest(session, 'facturapro_settings', 'on_conflict=empresa_id,key', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: { key: 'issuer', value: issuer }
    });
}

async function getSettingsRowsByPrefix(prefix, session) {
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
        const page = await companyRequest(
            session,
            'facturapro_settings',
            `select=key,value&key=like.${encodeURIComponent(`${prefix}%`)}&limit=1000&offset=${offset}`
        );
        rows.push(...page);
        if (page.length < 1000) return rows;
    }
}

async function getClients(session) {
    const rows = await getSettingsRowsByPrefix('client:', session);
    return validateClients(rows.map(row => ({ ...row.value, id: row.key.slice('client:'.length) })));
}

async function saveClient(session, client) {
    await companyRequest(session, 'facturapro_settings', 'on_conflict=empresa_id,key', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: {
            key: `client:${client.id}`,
            value: {
                name: client.name,
                ruc: client.ruc,
                dv: client.dv,
                phone: client.phone,
                email: client.email,
                address: client.address
            }
        }
    });
}

async function deleteClient(session, id) {
    const rows = await companyRequest(
        session,
        'facturapro_settings',
        `key=eq.${encodeURIComponent(`client:${id}`)}&select=key`,
        { method: 'DELETE', prefer: 'return=representation' }
    );
    return rows.length > 0;
}

function validateClientId(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) {
        const error = new Error('El identificador del cliente no es válido.');
        error.status = 400;
        throw error;
    }
    return id;
}

function ensureClientCapacity(clients, clientId) {
    if (clients.length >= 5000 && !clients.some(client => client.id === clientId)) {
        const error = new Error('El catálogo alcanzó el máximo de 5000 clientes.');
        error.status = 400;
        throw error;
    }
}

async function updateClient(session, client) {
    const id = validateClientId(client.id);
    const existing = await getClients(session);
    ensureClientCapacity(existing, id);
    await saveClient(session, client);
    return client;
}

async function removeClient(session, id) {
    const validId = validateClientId(id);
    if (!await deleteClient(session, validId)) return false;
    return true;
}

async function getContract(session, id) {
    const validId = validateContractId(id);
    const rows = await companyRequest(
        session,
        'facturapro_settings',
        `select=key,value&key=eq.${encodeURIComponent(`contract:${validId}`)}&limit=1`
    );
    return rows[0]?.value || null;
}

async function saveContract(session, contract) {
    const { id, ...value } = contract;
    await companyRequest(session, 'facturapro_settings', 'on_conflict=empresa_id,key', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: { key: `contract:${id}`, value }
    });
}

async function getContractPayments(session, contractId = null) {
    const prefix = contractId === null ? 'contract-payment:' : `contract-payment:${validateContractId(contractId)}:`;
    const rows = await getSettingsRowsByPrefix(prefix, session);
    return rows.map(row => {
        const match = row.key.match(/^contract-payment:([a-zA-Z0-9_-]{1,100}):(\d{4}-(0[1-9]|1[0-2]))$/);
        const value = row.value;
        if (!match || !value || typeof value !== 'object' || Array.isArray(value) ||
            value.contractId !== match[1] || value.month !== match[2] ||
            !isValidContractMonth(value.month) || !isValidContractPaymentDate(value.paidAt)) {
            throw new Error('Los datos de un pago de contrato guardado no son válidos.');
        }
        return { contractId: match[1], month: match[2], paidAt: value.paidAt };
    });
}

async function getContractCharges(session, contractId = null) {
    const prefix = contractId === null ? 'contract-charge:' : `contract-charge:${validateContractId(contractId)}:`;
    const rows = await getSettingsRowsByPrefix(prefix, session);
    return rows.map(row => {
        const match = row.key.match(/^contract-charge:([a-zA-Z0-9_-]{1,100}):(\d{4}-\d{2}-\d{2})$/);
        const value = row.value;
        const amount = Number(value?.amount);
        const roundedAmount = Math.round(amount * 100) / 100;
        if (!match || !value || typeof value !== 'object' || Array.isArray(value) ||
            value.contractId !== match[1] || value.dueDate !== match[2] ||
            !isValidContractPaymentDate(value.dueDate) ||
            !Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000 ||
            Math.abs(amount - roundedAmount) > 1e-8 ||
            (value.paidAt !== '' && !isValidContractPaymentDate(value.paidAt))) {
            throw new Error('Los datos de un cobro de contrato guardado no son válidos.');
        }
        return {
            contractId: match[1],
            dueDate: match[2],
            amount: roundedAmount,
            paidAt: value.paidAt || ''
        };
    });
}

async function saveContractCharge(session, contractId, dueDate, amount, paidAt = '') {
    const id = validateContractId(contractId);
    await companyRequest(session, 'facturapro_settings', 'on_conflict=empresa_id,key', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: {
            key: `contract-charge:${id}:${dueDate}`,
            value: { contractId: id, dueDate, amount, paidAt, updatedAt: new Date().toISOString() }
        }
    });
}

async function deleteContractPayments(session, contractId) {
    const id = validateContractId(contractId);
    await companyRequest(
        session,
        'facturapro_settings',
        `key=like.${encodeURIComponent(`contract-payment:${id}:%`)}&select=key`,
        { method: 'DELETE', prefer: 'return=representation' }
    );
}

async function deleteContractCharges(session, contractId) {
    const id = validateContractId(contractId);
    await companyRequest(
        session,
        'facturapro_settings',
        `key=like.${encodeURIComponent(`contract-charge:${id}:%`)}&select=key`,
        { method: 'DELETE', prefer: 'return=representation' }
    );
}

async function deleteContract(session, id) {
    const validId = validateContractId(id);
    await Promise.all([deleteContractPayments(session, validId), deleteContractCharges(session, validId)]);
    const rows = await companyRequest(
        session,
        'facturapro_settings',
        `key=eq.${encodeURIComponent(`contract:${validId}`)}&select=key`,
        { method: 'DELETE', prefer: 'return=representation' }
    );
    return rows.length > 0;
}

const contractSharePrefix = 'contract-share:';

function getRequestOrigin(request) {
    const origin = request.headers.origin;
    if (typeof origin === 'string' && origin) return origin.replace(/\/+$/, '');
    const protocol = request.headers['x-forwarded-proto'] || 'http';
    return `${protocol}://${request.headers.host}`;
}

function contractPortalUrl(request, token) {
    return new URL(`/portal-contrato.html?token=${encodeURIComponent(token)}`, getRequestOrigin(request)).toString();
}

async function createContractShareToken(session, contractId) {
    const id = validateContractId(contractId);
    const rows = await getSettingsRowsByPrefix(contractSharePrefix, session);
    const existing = rows.find(row => row.value && row.value.contractId === id);
    if (existing) return existing.key.slice(contractSharePrefix.length);
    const token = randomBytes(24).toString('base64url');
    await companyRequest(session, 'facturapro_settings', 'on_conflict=empresa_id,key', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: {
            key: `${contractSharePrefix}${token}`,
            value: { contractId: id, createdAt: new Date().toISOString() }
        }
    });
    return token;
}

async function getContractShareByToken(token) {
    if (typeof token !== 'string' || !/^[a-zA-Z0-9_-]{20,64}$/.test(token)) return null;
    const rows = await supabaseRequest(
        'facturapro_settings',
        `select=empresa_id,key,value&key=eq.${encodeURIComponent(`${contractSharePrefix}${token}`)}&limit=1`
    );
    const row = rows[0];
    if (!row || !row.value || typeof row.value.contractId !== 'string') return null;
    return {
        companyId: row.empresa_id,
        contractId: row.value.contractId,
        kind: row.value.kind === 'service' ? 'service' : 'contract'
    };
}

async function getInvoiceAnnotations(session) {
    const [noteRows, receiptRows] = await Promise.all([
        getSettingsRowsByPrefix('contract-invoice-note:', session),
        getSettingsRowsByPrefix('contract-invoice-receipt:', session)
    ]);
    const notes = new Map(noteRows.map(row => [String(row.key).slice('contract-invoice-note:'.length), row.value]));
    const receipts = new Map(receiptRows.map(row => [String(row.key).slice('contract-invoice-receipt:'.length), row.value]));
    return {
        correctionFor: id => typeof notes.get(id)?.message === 'string' ? notes.get(id).message : '',
        receiptFor: id => receipts.has(id)
            ? { name: String(receipts.get(id).fileName || ''), uploadedAt: String(receipts.get(id).uploadedAt || '') }
            : null
    };
}

function safeIssuerData(issuer) {
    return {
        name: issuer.name || 'FacturaPro',
        ruc: issuer.ruc || '',
        dv: issuer.dv || '',
        phone: issuer.phone || '',
        email: issuer.email || '',
        address: issuer.address || '',
        paymentDetails: issuer.paymentDetails && typeof issuer.paymentDetails === 'object' ? issuer.paymentDetails : {},
        achDetails: typeof issuer.achDetails === 'string' ? issuer.achDetails : ''
    };
}

async function getContractPortalData(token) {
    const share = await getContractShareByToken(token);
    if (!share) return null;
    const session = { companyId: share.companyId, system: true };
    const annotations = await getInvoiceAnnotations(session);
    const signatureRow = await getSettingValue(share.companyId, `contract-signature:${share.contractId}`);
    const signature = signatureRow
        ? { name: String(signatureRow.name || ''), signedAt: String(signatureRow.signedAt || '') }
        : null;
    if (share.kind === 'service') {
        const contract = await getSettingValue(share.companyId, `${serviceContractPrefix}${share.contractId}`);
        if (!contract) return null;
        const [issuer, invoiceRows] = await Promise.all([
            getIssuer(session),
            getSettingsRowsByPrefix(serviceInvoicePrefix, session)
        ]);
        const serviceInvoices = invoiceRows
            .filter(row => row.value?.contractId === share.contractId)
            .map(row => {
                const id = String(row.key).slice(serviceInvoicePrefix.length);
                return {
                    id,
                    number: row.value.invoiceNumber || '',
                    title: `Factura de contrato · ${row.value.period || ''}`,
                    period: row.value.period || '',
                    date: row.value.issueDate || '',
                    dueDate: row.value.dueDate || '',
                    status: row.value.status || 'Pendiente',
                    total: Number(row.value.amount) || 0,
                    paidAt: row.value.paidAt || '',
                    correction: annotations.correctionFor(id),
                    receipt: annotations.receiptFor(id)
                };
            })
            .sort((a, b) => String(b.date).localeCompare(String(a.date)));
        const pending = serviceInvoices
            .filter(invoice => invoice.status === 'Pendiente' || invoice.status === 'Vencida')
            .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)));
        return {
            issuer: safeIssuerData(issuer),
            contract: {
                id: share.contractId,
                clientName: contract.companyName || '',
                description: contract.title || 'Contrato de servicio',
                services: Array.isArray(contract.apps) && contract.apps.length
                    ? contract.apps
                    : contract.app ? [contract.app] : [],
                paymentMethods: Array.isArray(contract.paymentMethods) ? contract.paymentMethods : [],
                clauses: typeof contract.clauses === 'string' ? contract.clauses : '',
                notes: '',
                signature,
                startDate: contract.startDate || '',
                endDate: contract.endDate || '',
                billingIntervalDays: contract.billingCycle === 'Anual' ? 365 : 30,
                defaultChargeAmount: Number(contract.amount) || null,
                collectionStartedAt: contract.startDate || '',
                nextChargeDate: pending[0]?.dueDate || ''
            },
            invoices: serviceInvoices
        };
    }
    const contract = await getContract(session, share.contractId);
    if (!contract) return null;
    const [issuer, invoices, charges] = await Promise.all([
        getIssuer(session),
        listInvoices(session),
        getContractCharges(session, share.contractId)
    ]);
    return {
        issuer: safeIssuerData(issuer),
        contract: {
            id: share.contractId,
            clientName: contract.clientName || '',
            description: contract.description || '',
            services: [],
            paymentMethod: contract.paymentMethod || '',
            paymentMethods: contract.paymentMethod ? [contract.paymentMethod] : [],
            clauses: '',
            notes: typeof contract.notes === 'string' ? contract.notes : '',
            signature,
            startDate: getContractStartDate(contract),
            endDate: getContractEndDate(contract),
            billingIntervalDays: Number(contract.billingIntervalDays || 30),
            defaultChargeAmount: contract.defaultChargeAmount ?? contract.monthlyAmount ?? null,
            collectionStartedAt: getContractActivationDate(contract),
            nextChargeDate: getNextChargeDueDate(contract, charges)
        },
        invoices: invoices
            .filter(invoice => invoice.automaticContract?.contractId === share.contractId)
            .map(invoice => ({
                id: invoice.id,
                number: invoice.number || '',
                title: invoice.title || 'Factura de contrato',
                period: invoice.date ? invoice.date.slice(0, 7) : '',
                date: invoice.date || '',
                dueDate: invoice.dueDate || '',
                status: invoice.status || 'Emitida',
                total: invoice.totals?.grandTotal ?? 0,
                paidAt: invoice.paidAt || '',
                correction: annotations.correctionFor(invoice.id),
                receipt: annotations.receiptFor(invoice.id)
            }))
            .sort((a, b) => String(b.date).localeCompare(String(a.date)))
    };
}

const paymentReportPrefix = 'payment-report:';
const paymentIntegrationKey = 'payment-integration';
const paymentRateAttempts = new Map();

function isPlatformAdmin(session) {
    return Boolean(session?.email) && platformAdminEmails.has(session.email.trim().toLowerCase());
}

function requirePlatformAdmin(session) {
    if (!isPlatformAdmin(session)) {
        const error = new Error('Solo la administración de la plataforma puede gestionar los pagos de clientes.');
        error.status = 403;
        throw error;
    }
}

function normalizePaymentReport(id, companyId, companyName, value) {
    const report = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    return {
        id,
        companyId,
        companyName,
        amount: Number(report.amount) || 0,
        currency: typeof report.currency === 'string' ? report.currency : 'USD',
        paidAt: typeof report.paidAt === 'string' ? report.paidAt : '',
        method: typeof report.method === 'string' ? report.method : '',
        reference: typeof report.reference === 'string' ? report.reference : '',
        note: typeof report.note === 'string' ? report.note : '',
        receiptName: typeof report.receiptName === 'string' ? report.receiptName : '',
        source: typeof report.source === 'string' ? report.source : 'Externo',
        reportedByName: typeof report.reportedByName === 'string' ? report.reportedByName : '',
        status: ['Pendiente', 'Aprobado', 'Rechazado'].includes(report.status) ? report.status : 'Pendiente',
        createdAt: typeof report.createdAt === 'string' ? report.createdAt : '',
        reviewedAt: typeof report.reviewedAt === 'string' ? report.reviewedAt : '',
        reviewedBy: typeof report.reviewedBy === 'string' ? report.reviewedBy : '',
        reviewNote: typeof report.reviewNote === 'string' ? report.reviewNote : ''
    };
}

async function listPaymentReports() {
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
        const page = await supabaseRequest(
            'facturapro_settings',
            `select=empresa_id,key,value&key=like.${encodeURIComponent(`${paymentReportPrefix}%`)}&limit=1000&offset=${offset}`
        );
        rows.push(...page);
        if (page.length < 1000) break;
    }
    const companies = await supabaseRequest('facturapro_companies', 'select=id,name&limit=1000');
    const companyNames = new Map(companies.map(company => [company.id, company.name]));
    return rows
        .map(row => normalizePaymentReport(
            String(row.key).slice(paymentReportPrefix.length),
            row.empresa_id,
            companyNames.get(row.empresa_id) || row.empresa_id,
            row.value
        ))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function getPaymentIntegration(companyId) {
    const rows = await supabaseRequest(
        'facturapro_settings',
        `select=value&empresa_id=eq.${encodeURIComponent(companyId)}&key=eq.${paymentIntegrationKey}&limit=1`
    );
    return rows[0]?.value || null;
}

async function savePaymentReport(companyId, report) {
    const id = randomBytes(12).toString('hex');
    await companyRequest({ companyId, system: true }, 'facturapro_settings', 'on_conflict=empresa_id,key', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: { key: `${paymentReportPrefix}${id}`, value: report }
    });
    return id;
}

function paymentRateAllowed(bucket, ip) {
    const now = Date.now();
    const key = `${bucket}:${ip}`;
    const lastAttempt = paymentRateAttempts.get(key) || 0;
    if (now - lastAttempt < 60_000) return false;
    paymentRateAttempts.set(key, now);
    if (paymentRateAttempts.size > 5000) paymentRateAttempts.clear();
    return true;
}

function getNextChargeDueDate(contract, charges) {
    const activationDate = getContractActivationDate(contract);
    const billingIntervalDays = Number(contract.billingIntervalDays || 30);
    if (!activationDate || !isValidContractBillingInterval(billingIntervalDays)) return '';
    const lastPaidCharge = charges
        .filter(charge => charge.paidAt)
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
        .at(-1);
    const startDate = getContractStartDate(contract);
    let nextDueDate;
    if (lastPaidCharge) {
        const baseDate = lastPaidCharge.paidAt > lastPaidCharge.dueDate ? lastPaidCharge.paidAt : lastPaidCharge.dueDate;
        nextDueDate = addContractDays(baseDate, billingIntervalDays);
    } else if (isValidContractPaymentDate(startDate) && startDate >= activationDate) {
        nextDueDate = startDate;
    } else {
        nextDueDate = activationDate;
    }
    const endDate = getContractEndDate(contract);
    if (endDate && nextDueDate > endDate) return '';
    return nextDueDate;
}

function formatInvoicePdfDate(value) {
    return isValidContractPaymentDate(value)
        ? `${value.slice(8, 10)}/${value.slice(5, 7)}/${value.slice(0, 4)}`
        : '—';
}

function formatInvoicePdfMoney(value) {
    return `$${(Number(value) || 0).toFixed(2)}`;
}

function createInvoicePdf(invoice, issuer) {
    return new Promise((resolve, reject) => {
        const invoiceTitle = invoice.title ||
            (invoice.automaticContract ? 'Factura de contrato' : issuer.name || 'Factura comercial');
        const document = new PDFDocument({
            size: 'LETTER',
            margin: 42,
            bufferPages: true,
            info: {
                Title: `${invoiceTitle} ${invoice.number}`,
                Author: issuer.name,
                Subject: invoiceTitle,
                CreationDate: new Date(`${invoice.date}T00:00:00.000Z`)
            }
        });
        const chunks = [];
        document.on('data', chunk => chunks.push(chunk));
        document.on('error', reject);
        document.on('end', () => resolve(Buffer.concat(chunks)));

        const pageWidth = document.page.width;
        const pageHeight = document.page.height;
        const margin = 42;
        const contentWidth = pageWidth - margin * 2;
        const bottomLimit = pageHeight - 72;
        const colors = {
            navy: '#0f172a',
            slate: '#334155',
            muted: '#64748b',
            line: '#e2e8f0',
            pale: '#f8fafc',
            green: '#047857',
            greenPale: '#ecfdf5',
            white: '#ffffff'
        };
        const rucLine = issuer.ruc
            ? `RUC: ${issuer.ruc}${issuer.dv ? ` · DV: ${issuer.dv}` : ''}`
            : '';
        const issuerLines = [
            ...(invoice.automaticContract && issuer.name ? [issuer.name] : []),
            rucLine,
            issuer.address,
            issuer.phone,
            issuer.email
        ].filter(Boolean);

        const drawPageAccent = () => {
            document.save();
            document.rect(0, 0, pageWidth, 6).fill(colors.green);
            document.fillColor(colors.muted).font('Helvetica-Bold').fontSize(8)
                .text('FACTURAPRO  /  FACTURA COMERCIAL', margin, 18, {
                    width: contentWidth * 0.55,
                    lineBreak: false
                });
            document.fillColor(colors.slate).font('Helvetica').fontSize(8)
                .text(invoice.number, margin + contentWidth * 0.55, 18, {
                    width: contentWidth * 0.45,
                    align: 'right',
                    lineBreak: false
                });
            document.moveTo(margin, 34).lineTo(pageWidth - margin, 34)
                .strokeColor(colors.line).lineWidth(0.7).stroke();
            document.restore();
        };
        document.on('pageAdded', drawPageAccent);
        drawPageAccent();

        const issuerWidth = 310;
        const invoiceX = margin + contentWidth * 0.61;
        const invoiceWidth = contentWidth * 0.39;
        const invoiceTitleHeight = Math.max(20, document.heightOfString(invoiceTitle, {
            width: issuerWidth,
            font: 'Helvetica-Bold',
            fontSize: 17,
            lineGap: 1
        }));
        const issuerDetailsHeight = issuerLines.reduce((height, line) => height + document.heightOfString(line, {
            width: issuerWidth,
            font: 'Helvetica',
            fontSize: 8,
            lineGap: 1
        }) + 2, 0);
        const invoiceNumberHeight = document.heightOfString(invoice.number, {
            width: invoiceWidth,
            font: 'Helvetica-Bold',
            fontSize: 13,
            lineGap: 1
        });
        const headerHeight = Math.max(142, 43 + invoiceTitleHeight + issuerDetailsHeight, 92 + invoiceNumberHeight);
        document.rect(0, 6, pageWidth, headerHeight).fill(colors.navy);
        document.fillColor(colors.white).font('Helvetica-Bold').fontSize(17)
            .text(invoiceTitle, margin, 28, {
                width: issuerWidth,
                lineGap: 1
            });
        let issuerY = 31 + invoiceTitleHeight;
        issuerLines.forEach(line => {
            const lineHeight = document.heightOfString(line, {
                width: issuerWidth,
                font: 'Helvetica',
                fontSize: 8,
                lineGap: 1
            });
            document.fillColor('#cbd5e1').font('Helvetica').fontSize(8)
                .text(line, margin, issuerY, { width: issuerWidth, lineGap: 1 });
            issuerY += lineHeight + 2;
        });
        document.fillColor('#a7f3d0').font('Helvetica-Bold').fontSize(8)
            .text('FACTURA COMERCIAL', invoiceX, 29, {
                width: invoiceWidth,
                align: 'right'
            });
        document.fillColor(colors.white).font('Helvetica-Bold').fontSize(13)
            .text(invoice.number, invoiceX, 49, {
                width: invoiceWidth,
                align: 'right',
                lineGap: 1
            });
        const statusColors = invoice.status === 'Pagada'
            ? { background: '#064e3b', text: '#a7f3d0' }
            : invoice.status === 'Anulada'
                ? { background: '#881337', text: '#fecdd3' }
                : { background: '#78350f', text: '#fde68a' };
        const statusWidth = document.widthOfString(invoice.status, {
            font: 'Helvetica-Bold',
            fontSize: 8
        }) + 20;
        const statusX = pageWidth - margin - statusWidth;
        document.roundedRect(statusX, headerHeight - 33, statusWidth, 19, 9)
            .fill(statusColors.background);
        document.fillColor(statusColors.text).font('Helvetica-Bold').fontSize(8)
            .text(invoice.status, statusX + 10, headerHeight - 28, { lineBreak: false });

        const drawInfoCard = (x, y, width, title, lines) => {
            const innerWidth = width - 28;
            const lineHeights = lines.map(line => document.heightOfString(line, {
                width: innerWidth,
                font: 'Helvetica',
                fontSize: 8.5,
                lineGap: 2
            }));
            const height = 43 + lineHeights.reduce((sum, lineHeight) => sum + lineHeight + 3, 0);
            document.roundedRect(x, y, width, height, 8)
                .fillAndStroke(colors.pale, colors.line);
            document.fillColor(colors.green).font('Helvetica-Bold').fontSize(7.5)
                .text(title.toUpperCase(), x + 14, y + 12, {
                    width: innerWidth
                });
            let lineY = y + 28;
            lines.forEach((line, index) => {
                document.fillColor(index === 0 ? colors.slate : colors.muted)
                    .font(index === 0 ? 'Helvetica-Bold' : 'Helvetica')
                    .fontSize(8.5)
                    .text(line, x + 14, lineY, { width: innerWidth, lineGap: 2 });
                lineY += lineHeights[index] + 3;
            });
            return height;
        };

        let y = headerHeight + 24;
        const gap = 12;
        const cardWidth = (contentWidth - gap) / 2;
        const clientLines = [
            invoice.client.name || 'Cliente',
            invoice.client.ruc ? `RUC / identificación: ${invoice.client.ruc}` : '',
            invoice.client.address,
            invoice.client.phone ? `Tel: ${invoice.client.phone}` : '',
            invoice.client.email
        ].filter(Boolean);
        const detailsLines = [
            `Emisión: ${formatInvoicePdfDate(invoice.date)}`,
            `Vencimiento: ${formatInvoicePdfDate(invoice.dueDate)}`,
            invoice.paymentTerms ? `Condición: ${invoice.paymentTerms}` : ''
        ].filter(Boolean);
        const detailsHeight = drawInfoCard(margin, y, cardWidth, 'Datos de la factura', detailsLines);
        const clientHeight = drawInfoCard(
            margin + cardWidth + gap,
            y,
            cardWidth,
            'Facturar a (guía)',
            clientLines
        );
        y += Math.max(detailsHeight, clientHeight) + 25;

        const tableX = margin;
        const quantityWidth = 42;
        const descriptionWidth = 220;
        const unitWidth = 82;
        const taxWidth = 62;
        const totalWidth = contentWidth - quantityWidth - descriptionWidth - unitWidth - taxWidth;
        const descriptionX = tableX + quantityWidth;
        const unitX = descriptionX + descriptionWidth;
        const taxX = unitX + unitWidth;
        const totalX = taxX + taxWidth;
        const headerHeightForTable = 27;
        const rowTextOptions = {
            width: descriptionWidth - 20,
            font: 'Helvetica',
            fontSize: 8.5,
            lineGap: 2
        };
        const drawTableHeader = (tableY, continuation = false) => {
            document.fillColor(colors.navy).font('Helvetica-Bold').fontSize(10)
                .text(continuation ? 'Detalle de servicios (continuación)' : 'Detalle de servicios',
                    tableX, tableY, { lineBreak: false });
            const headerY = tableY + 20;
            document.roundedRect(tableX, headerY, contentWidth, headerHeightForTable, 5)
                .fill('#e2e8f0');
            document.fillColor(colors.slate).font('Helvetica-Bold').fontSize(7.5);
            document.text('CANT.', tableX + 8, headerY + 9, { width: quantityWidth - 12 });
            document.text('DESCRIPCIÓN', descriptionX + 8, headerY + 9, {
                width: descriptionWidth - 14
            });
            document.text('PRECIO', unitX, headerY + 9, {
                width: unitWidth - 8,
                align: 'right'
            });
            document.text('ITBMS', taxX, headerY + 9, {
                width: taxWidth,
                align: 'center'
            });
            document.text('TOTAL', totalX, headerY + 9, {
                width: totalWidth - 8,
                align: 'right'
            });
            return headerY + headerHeightForTable;
        };
        const addContentPage = () => {
            document.addPage();
            return drawTableHeader(52, true);
        };
        y = drawTableHeader(y);
        invoice.items.forEach((item, index) => {
            const description = item.description || 'Servicio';
            const descriptionHeight = document.heightOfString(description, rowTextOptions);
            const rowHeight = Math.max(32, descriptionHeight + 14);
            if (y + rowHeight > bottomLimit) y = addContentPage();

            if (index % 2 === 1) {
                document.rect(tableX, y, contentWidth, rowHeight).fill('#f8fafc');
            }
            const textY = y + Math.max(8, (rowHeight - descriptionHeight) / 2);
            const lineTotal = item.qty * item.price * (item.itbms ? 1.07 : 1);
            document.fillColor(colors.slate).font('Helvetica').fontSize(8.5);
            document.text(String(item.qty), tableX + 8, textY, {
                width: quantityWidth - 12,
                align: 'center',
                lineBreak: false
            });
            document.text(description, descriptionX + 8, y + 7, rowTextOptions);
            document.text(formatInvoicePdfMoney(item.price), unitX, textY, {
                width: unitWidth - 8,
                align: 'right',
                lineBreak: false
            });
            document.text(item.itbms ? '7%' : 'Exento', taxX, textY, {
                width: taxWidth,
                align: 'center',
                lineBreak: false
            });
            document.font('Helvetica-Bold').text(formatInvoicePdfMoney(lineTotal), totalX, textY, {
                width: totalWidth - 8,
                align: 'right',
                lineBreak: false
            });
            document.moveTo(tableX, y + rowHeight).lineTo(tableX + contentWidth, y + rowHeight)
                .strokeColor(colors.line).lineWidth(0.6).stroke();
            y += rowHeight;
        });
        y += 22;

        const paymentMethod = getInvoicePaymentMethod(invoice);
        const paymentInstruction = paymentMethod
            ? issuer.paymentDetails?.[paymentMethod] ||
                (paymentMethod === achPaymentMethod ? issuer.achDetails : '') ||
                ''
            : '';
        const auxiliaryLines = [
            ...(invoice.notes ? [`Notas: ${invoice.notes}`] : []),
            ...(paymentMethod ? [`Método de pago: ${paymentMethod}`] : []),
            ...(paymentInstruction ? [`Instrucciones: ${paymentInstruction}`] : [])
        ];
        const auxiliaryWidth = 250;
        const auxiliaryTextHeight = auxiliaryLines.reduce((sum, line) => sum +
            document.heightOfString(line, {
                width: auxiliaryWidth - 28,
                font: 'Helvetica',
                fontSize: 8.5,
                lineGap: 2
            }) + 8, 0);
        const totalsRows = [
            ['Subtotal', invoice.totals.subtotal],
            ...(invoice.totals.discount > 0 ? [['Descuento', -invoice.totals.discount]] : []),
            ['ITBMS', invoice.totals.itbms]
        ];
        const auxiliaryHeight = auxiliaryLines.length ? 48 + auxiliaryTextHeight : 64;
        const summaryHeight = Math.max(auxiliaryHeight, totalsRows.length * 19 + 55);
        if (y + summaryHeight > bottomLimit) y = addContentPage() + 14;

        document.roundedRect(margin, y, auxiliaryWidth, summaryHeight, 8)
            .fillAndStroke(colors.pale, colors.line);
        document.fillColor(colors.green).font('Helvetica-Bold').fontSize(7.5)
            .text(auxiliaryLines.length ? 'NOTAS Y PAGO' : 'INFORMACIÓN', margin + 14, y + 13, {
                width: auxiliaryWidth - 28
            });
        if (auxiliaryLines.length) {
            let auxiliaryY = y + 30;
            auxiliaryLines.forEach(line => {
                const lineHeight = document.heightOfString(line, {
                    width: auxiliaryWidth - 28,
                    font: 'Helvetica',
                    fontSize: 8.5,
                    lineGap: 2
                });
                document.fillColor(colors.slate).font('Helvetica').fontSize(8.5)
                    .text(line, margin + 14, auxiliaryY, {
                        width: auxiliaryWidth - 28,
                        lineGap: 2
                    });
                auxiliaryY += lineHeight + 8;
            });
        } else {
            document.fillColor(colors.muted).font('Helvetica').fontSize(8.5)
                .text('Gracias por su preferencia.', margin + 14, y + 32, {
                    width: auxiliaryWidth - 28
                });
        }

        const totalsWidth = 244;
        const totalsX = pageWidth - margin - totalsWidth;
        document.roundedRect(totalsX, y, totalsWidth, summaryHeight, 8)
            .fillAndStroke(colors.white, colors.line);
        let totalsY = y + 13;
        totalsRows.forEach(([label, amount]) => {
            document.fillColor(colors.muted).font('Helvetica').fontSize(8.5)
                .text(label, totalsX + 14, totalsY, { width: 110 });
            document.fillColor(colors.slate).font('Helvetica').fontSize(8.5)
                .text(amount < 0
                    ? `-${formatInvoicePdfMoney(Math.abs(amount))}`
                    : formatInvoicePdfMoney(amount), totalsX + 130, totalsY, {
                    width: totalsWidth - 144,
                    align: 'right'
                });
            totalsY += 19;
        });
        const grandTotalY = y + summaryHeight - 37;
        document.roundedRect(totalsX + 10, grandTotalY, totalsWidth - 20, 27, 5)
            .fill(colors.navy);
        document.fillColor(colors.white).font('Helvetica-Bold').fontSize(9)
            .text('TOTAL USD', totalsX + 20, grandTotalY + 8, { width: 90 });
        document.fillColor('#6ee7b7').font('Helvetica-Bold').fontSize(10)
            .text(formatInvoicePdfMoney(invoice.totals.grandTotal), totalsX + 110, grandTotalY + 7, {
                width: totalsWidth - 130,
                align: 'right'
            });

        const pageRange = document.bufferedPageRange();
        for (let pageIndex = pageRange.start; pageIndex < pageRange.start + pageRange.count; pageIndex++) {
            document.switchToPage(pageIndex);
            document.save();
            document.moveTo(margin, pageHeight - 72).lineTo(pageWidth - margin, pageHeight - 72)
                .strokeColor(colors.line).lineWidth(0.7).stroke();
            document.fillColor(colors.muted).font('Helvetica').fontSize(7.5)
                .text('Documento comercial · República de Panamá · USD', margin, pageHeight - 60, {
                    width: contentWidth * 0.7,
                    lineBreak: false
                });
            document.text(`Página ${pageIndex + 1} de ${pageRange.count}`, margin + contentWidth * 0.7,
                pageHeight - 60, {
                    width: contentWidth * 0.3,
                    align: 'right',
                    lineBreak: false
                });
            document.restore();
        }
        document.end();
    });
}

function escapeEmailHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);
}

function createInvoiceEmailContent(invoice, issuer, { reminderLabel = '' } = {}) {
    const paymentMethod = getInvoicePaymentMethod(invoice);
    const paymentInstruction = paymentMethod
        ? issuer.paymentDetails?.[paymentMethod] ||
            (paymentMethod === achPaymentMethod ? issuer.achDetails : '') ||
            ''
        : '';
    const paymentDetails = [
        paymentMethod ? `Método de pago: ${paymentMethod}` : '',
        paymentInstruction ? `Instrucciones: ${paymentInstruction}` : ''
    ].filter(Boolean).join('\n');
    const itemRows = invoice.items.map(item => `
        <tr>
            <td style="padding:12px 0;border-bottom:1px solid #e2e8f0;color:#334155;font-size:14px;">
                ${escapeEmailHtml(item.description)}
                <div style="padding-top:4px;color:#64748b;font-size:12px;">
                    ${item.qty} × ${formatInvoicePdfMoney(item.price)} · ${item.itbms ? 'ITBMS 7%' : 'Exento'}
                </div>
            </td>
            <td align="right" style="padding:12px 0;border-bottom:1px solid #e2e8f0;color:#0f172a;font-size:14px;font-weight:600;white-space:nowrap;">
                ${formatInvoicePdfMoney(item.qty * item.price)}
            </td>
        </tr>`).join('');
    const discountRow = invoice.totals.discount > 0
        ? `<tr><td style="padding:4px 0;color:#64748b;font-size:13px;">Descuento</td><td align="right" style="padding:4px 0;color:#64748b;font-size:13px;">−${formatInvoicePdfMoney(invoice.totals.discount)}</td></tr>`
        : '';
    const textItems = invoice.items.map(item =>
        `- ${item.qty} x ${item.description}: ${formatInvoicePdfMoney(item.qty * item.price)} (${item.itbms ? 'ITBMS 7%' : 'exento'})`
    ).join('\n');

    return {
        html: `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f1f5f9;padding:32px 12px;">
        <tr><td align="center">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;">
                <tr>
                    <td style="padding:24px 32px;background-color:#0f172a;">
                        <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                            <tr>
                                <td style="color:#ffffff;font-size:18px;font-weight:700;">${escapeEmailHtml(issuer.name)}</td>
                                <td align="right" style="color:#a7f3d0;font-size:11px;font-weight:700;letter-spacing:1.2px;">FACTURAPRO</td>
                            </tr>
                        </table>
                        <p style="margin:24px 0 5px;color:#a7f3d0;font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;">${escapeEmailHtml(invoice.title || 'Factura comercial')}</p>
                        <h1 style="margin:0;color:#ffffff;font-size:24px;line-height:1.3;">${escapeEmailHtml(invoice.number)}</h1>
                    </td>
                </tr>
                <tr>
                    <td style="padding:28px 32px 12px;">
                        <p style="margin:0 0 10px;color:#0f172a;font-size:16px;font-weight:700;">Hola ${escapeEmailHtml(invoice.client.name)},</p>
                        <p style="margin:0;color:#475569;font-size:14px;line-height:1.7;">
                            ${reminderLabel
                                ? `${escapeEmailHtml(reminderLabel)}. El saldo continúa pendiente.`
                                : 'Te compartimos el resumen de tu factura. Encontrarás el documento completo en PDF adjunto a este correo.'}
                        </p>
                    </td>
                </tr>
                <tr>
                    <td style="padding:16px 32px;">
                        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">
                            <tr>
                                <td style="padding:16px;color:#475569;font-size:12px;">TOTAL A PAGAR</td>
                                <td align="right" style="padding:16px;color:#047857;font-size:22px;font-weight:700;white-space:nowrap;">${formatInvoicePdfMoney(invoice.totals.grandTotal)} USD</td>
                            </tr>
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="padding:8px 32px 12px;">
                        <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                            <tr>
                                <td style="padding:7px 0;color:#64748b;font-size:13px;">Fecha de emisión</td>
                                <td align="right" style="padding:7px 0;color:#334155;font-size:13px;">${formatInvoicePdfDate(invoice.date)}</td>
                            </tr>
                            <tr>
                                <td style="padding:7px 0;color:#64748b;font-size:13px;">Fecha de vencimiento</td>
                                <td align="right" style="padding:7px 0;color:#334155;font-size:13px;font-weight:700;">${formatInvoicePdfDate(invoice.dueDate)}</td>
                            </tr>
                        </table>
                    </td>
                </tr>
                ${paymentDetails ? `<tr><td style="padding:0 32px 16px;color:#334155;font-size:13px;line-height:1.6;"><strong>Datos para pagar</strong><br>${escapeEmailHtml(paymentDetails).replace(/\n/g, '<br>')}</td></tr>` : ''}
                <tr>
                    <td style="padding:16px 32px 8px;">
                        <h2 style="margin:0 0 8px;color:#0f172a;font-size:15px;">Resumen de cargos</h2>
                        <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                            ${itemRows}
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="padding:12px 32px 24px;">
                        <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                            <tr><td style="padding:4px 0;color:#64748b;font-size:13px;">Subtotal</td><td align="right" style="padding:4px 0;color:#64748b;font-size:13px;">${formatInvoicePdfMoney(invoice.totals.subtotal)}</td></tr>
                            ${discountRow}
                            <tr><td style="padding:4px 0;color:#64748b;font-size:13px;">ITBMS</td><td align="right" style="padding:4px 0;color:#64748b;font-size:13px;">${formatInvoicePdfMoney(invoice.totals.itbms)}</td></tr>
                            <tr><td colspan="2" style="padding-top:10px;border-top:1px solid #cbd5e1;"></td></tr>
                            <tr><td style="padding:4px 0;color:#0f172a;font-size:15px;font-weight:700;">Total</td><td align="right" style="padding:4px 0;color:#047857;font-size:15px;font-weight:700;">${formatInvoicePdfMoney(invoice.totals.grandTotal)} USD</td></tr>
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="padding:0 32px 28px;">
                        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#ecfdf5;border-radius:10px;">
                            <tr><td style="padding:14px 16px;color:#065f46;font-size:13px;line-height:1.6;">
                                <strong>PDF adjunto</strong><br>Guarda el archivo adjunto para consultar o imprimir el detalle completo.
                            </td></tr>
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="padding:20px 32px;background-color:#f8fafc;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;line-height:1.7;">
                        Saludos,<br><strong style="color:#334155;">${escapeEmailHtml(issuer.name)}</strong>
                        <p style="margin:10px 0 0;color:#94a3b8;font-size:11px;">Mensaje generado automáticamente por FacturaPro.</p>
                    </td>
                </tr>
            </table>
        </td></tr>
    </table>
</body>
</html>`,
        text: `Hola ${invoice.client.name},

${reminderLabel ? `${reminderLabel}. El saldo continúa pendiente.` : `Te compartimos tu factura ${invoice.number}, emitida por ${issuer.name}.`}

Fecha de emisión: ${formatInvoicePdfDate(invoice.date)}
Fecha de vencimiento: ${formatInvoicePdfDate(invoice.dueDate)}
${paymentDetails ? `\n${paymentDetails}\n` : ''}
Total a pagar: ${formatInvoicePdfMoney(invoice.totals.grandTotal)} USD

Resumen de cargos:
${textItems}

Subtotal: ${formatInvoicePdfMoney(invoice.totals.subtotal)}
Descuento: ${formatInvoicePdfMoney(invoice.totals.discount)}
ITBMS: ${formatInvoicePdfMoney(invoice.totals.itbms)}
Total: ${formatInvoicePdfMoney(invoice.totals.grandTotal)} USD

Adjuntamos el PDF con el detalle completo.

Saludos,
${issuer.name}`
    };
}

async function sendInvoiceEmail(invoice, issuer, options = {}) {
    if (!resendConfigured) {
        const error = new Error('Configura Resend en el servidor antes de enviar correos.');
        error.status = 503;
        throw error;
    }
    const recipient = invoice.client.email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
        throw new Error('El cliente no tiene un correo electrónico válido.');
    }
    const pdf = await createInvoicePdf(invoice, issuer);
    const safeNumber = invoice.number.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
    const emailContent = createInvoiceEmailContent(invoice, issuer, options);
    const subjectPrefix = options.reminderLabel ? `${options.reminderLabel} · ` : '';
    const requestBody = JSON.stringify({
        from: resendFromEmail,
        to: [recipient],
        subject: `${subjectPrefix}${invoice.title || 'Factura'} ${invoice.number} · ${issuer.name}`,
        html: emailContent.html,
        text: emailContent.text,
        attachments: [{
            filename: `Factura-${safeNumber}.pdf`,
            content: pdf.toString('base64')
        }]
    });
    const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': createHash('sha256')
                .update(invoice.id)
                .update('\0')
                .update(requestBody)
                .digest('hex')
        },
        signal: AbortSignal.timeout(15000),
        body: requestBody
    });
    if (!response.ok) {
        let responseBody;
        try {
            responseBody = await response.json();
        } catch (parseError) {
            if (!(parseError instanceof SyntaxError)) throw parseError;
        }
        const providerMessage = typeof responseBody?.message === 'string'
            ? responseBody.message
            : typeof responseBody?.error === 'string'
                ? responseBody.error
                : '';
        const safeProviderMessage = providerMessage.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 300);
        const detail = safeProviderMessage ? `: ${safeProviderMessage}` : '';
        const error = new Error(`Resend rechazó el correo (HTTP ${response.status})${detail}`);
        error.status = 502;
        throw error;
    }
    return response.json();
}

function createContractEmailContent({ contract, invoices, issuer, shareUrl }) {
    const pending = invoices.filter(invoice => invoice.status === 'Pendiente' || invoice.status === 'Vencida');
    const rows = pending.map(invoice => `
        <tr>
            <td style="padding:8px 6px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${escapeEmailHtml(invoice.number || '—')}</td>
            <td style="padding:8px 6px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#64748b;">${escapeEmailHtml(invoice.title || 'Factura de contrato')}</td>
            <td style="padding:8px 6px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#64748b;">${formatInvoicePdfDate(invoice.dueDate)}</td>
            <td style="padding:8px 6px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#0f172a;text-align:right;font-weight:600;">${formatInvoicePdfMoney(invoice.totals?.grandTotal ?? 0)} USD</td>
        </tr>`).join('');
    const html = `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
  <tr><td style="padding:22px 28px;background:#0f172a;color:#fff;">
    <div style="font-size:21px;font-weight:800;">${escapeEmailHtml(issuer.name)}</div>
    <div style="margin-top:4px;color:#94a3b8;font-size:11px;letter-spacing:1px;text-transform:uppercase;">Contrato de servicio</div>
  </td></tr>
  <tr><td style="padding:28px;">
    <h1 style="margin:0 0 14px;color:#0f172a;font-size:20px;line-height:1.35;">Hola ${escapeEmailHtml(contract.clientName || 'cliente')},</h1>
    <p style="margin:0 0 16px;color:#475569;font-size:14px;line-height:1.7;">Te compartimos el resumen de tu contrato de servicio <strong>${escapeEmailHtml(contract.description)}</strong>.</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 18px;border:1px solid #e2e8f0;border-radius:10px;">
      <tr><td style="padding:11px 14px;color:#64748b;font-size:12px;">Plan</td><td style="padding:11px 14px;color:#0f172a;font-size:12px;font-weight:600;text-align:right;">${contract.defaultChargeAmount ? `${formatInvoicePdfMoney(contract.defaultChargeAmount)} USD` : 'Según factura'} cada ${Number(contract.billingIntervalDays || 30)} días</td></tr>
      <tr><td style="padding:11px 14px;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;">Vigencia</td><td style="padding:11px 14px;border-top:1px solid #e2e8f0;color:#0f172a;font-size:12px;font-weight:600;text-align:right;">${formatInvoicePdfDate(getContractStartDate(contract))} – ${getContractEndDate(contract) ? formatInvoicePdfDate(getContractEndDate(contract)) : 'Indefinida'}</td></tr>
      <tr><td style="padding:11px 14px;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;">Próximo cobro</td><td style="padding:11px 14px;border-top:1px solid #e2e8f0;color:#0f172a;font-size:12px;font-weight:600;text-align:right;">${contract.collectionStartedAt ? formatInvoicePdfDate(contract.nextChargeDate || '') : 'Aún no iniciado'}</td></tr>
    </table>
    ${pending.length ? `<h2 style="margin:0 0 8px;color:#0f172a;font-size:15px;">Facturas pendientes</h2>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 18px;">
      <tr><th align="left" style="padding:4px 6px;color:#94a3b8;font-size:10px;text-transform:uppercase;">Factura</th><th align="left" style="padding:4px 6px;color:#94a3b8;font-size:10px;text-transform:uppercase;">Concepto</th><th align="left" style="padding:4px 6px;color:#94a3b8;font-size:10px;text-transform:uppercase;">Vence</th><th align="right" style="padding:4px 6px;color:#94a3b8;font-size:10px;text-transform:uppercase;">Total</th></tr>
      ${rows}
    </table>` : '<p style="margin:0 0 18px;color:#047857;font-size:13px;font-weight:600;">No tienes facturas pendientes de este contrato.</p>'}
    <p style="margin:0 0 20px;color:#475569;font-size:13px;line-height:1.7;">Puedes consultar el detalle del contrato y todas tus facturas en el portal del cliente:</p>
    <table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 auto 6px;"><tr><td style="border-radius:8px;background:#059669;">
      <a href="${escapeEmailHtml(shareUrl)}" style="display:inline-block;padding:12px 22px;color:#fff;font-size:14px;font-weight:700;text-decoration:none;">Ver mis facturas</a>
    </td></tr></table>
    <p style="margin:14px 0 0;color:#94a3b8;font-size:11px;text-align:center;word-break:break-all;">${escapeEmailHtml(shareUrl)}</p>
  </td></tr>
  <tr><td style="padding:18px 28px 24px;color:#94a3b8;font-size:11px;text-align:center;border-top:1px solid #e2e8f0;">
    ${escapeEmailHtml(issuer.name)} · ${escapeEmailHtml(issuer.email)}<br>
    Mensaje generado automáticamente por FacturaPro. Una app de Vendors, S.A.
  </td></tr>
</table>
</body></html>`;
    const text = [
        `Hola ${contract.clientName || 'cliente'},`,
        '',
        `Te compartimos el resumen de tu contrato de servicio: ${contract.description}`,
        `Plan: ${contract.defaultChargeAmount ? `${formatInvoicePdfMoney(contract.defaultChargeAmount)} USD` : 'Según factura'} cada ${Number(contract.billingIntervalDays || 30)} días`,
        `Vigencia: ${formatInvoicePdfDate(getContractStartDate(contract))} – ${getContractEndDate(contract) ? formatInvoicePdfDate(getContractEndDate(contract)) : 'Indefinida'}`,
        '',
        pending.length ? 'Facturas pendientes:' : 'No tienes facturas pendientes de este contrato.',
        ...pending.map(invoice => `- ${invoice.number || '—'} · ${invoice.title || 'Factura de contrato'} · vence ${formatInvoicePdfDate(invoice.dueDate)} · ${formatInvoicePdfMoney(invoice.totals?.grandTotal ?? 0)} USD`),
        '',
        'Consulta el detalle y todas tus facturas aquí:',
        shareUrl,
        '',
        `${issuer.name}`,
        'Una app de Vendors, S.A.'
    ].join('\n');
    return { html, text };
}

async function sendContractEmail({ contract, recipient, invoices, issuer, shareUrl }) {
    if (!resendConfigured) {
        const error = new Error('Configura Resend en el servidor antes de enviar correos.');
        error.status = 503;
        throw error;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
        const error = new Error('El cliente no tiene un correo electrónico válido.');
        error.status = 400;
        throw error;
    }
    const content = createContractEmailContent({ contract, invoices, issuer, shareUrl });
    const requestBody = JSON.stringify({
        from: resendFromEmail,
        to: [recipient],
        subject: `Contrato de servicio · ${contract.description} · ${issuer.name}`,
        html: content.html,
        text: content.text
    });
    const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': createHash('sha256')
                .update(contract.id)
                .update('\0')
                .update(requestBody)
                .digest('hex')
        },
        signal: AbortSignal.timeout(15000),
        body: requestBody
    });
    if (!response.ok) {
        const error = new Error(`Resend rechazó el correo del contrato (HTTP ${response.status})`);
        error.status = 502;
        throw error;
    }
    return response.json();
}

async function sendInvoiceWithStatus(invoice, issuer, session) {
    const lastAttemptAt = new Date().toISOString();
    const pendingInvoice = {
        ...invoice,
        automaticContract: {
            ...invoice.automaticContract,
            email: { ...invoice.automaticContract.email, status: 'pending', lastAttemptAt }
        },
        updatedAt: lastAttemptAt
    };
    await saveInvoice(session, pendingInvoice);
    try {
        const response = await sendInvoiceEmail(pendingInvoice, issuer);
        const sentAt = new Date().toISOString();
        const sentInvoice = {
            ...pendingInvoice,
            automaticContract: {
                ...pendingInvoice.automaticContract,
                email: {
                    status: 'sent',
                    lastAttemptAt,
                    sentAt,
                    providerId: typeof response?.id === 'string' ? response.id.slice(0, 200) : ''
                }
            },
            updatedAt: sentAt
        };
        await saveInvoice(session, sentInvoice);
        return sentInvoice;
    } catch (error) {
        const failedAt = new Date().toISOString();
        const failedInvoice = {
            ...pendingInvoice,
            automaticContract: {
                ...pendingInvoice.automaticContract,
                email: {
                    status: 'failed',
                    lastAttemptAt,
                    failedAt,
                    error: error.message.slice(0, 300)
                }
            },
            updatedAt: failedAt
        };
        await saveInvoice(session, failedInvoice);
        throw error;
    }
}

function getInvoiceReminderEvent(invoice, today) {
    if (!isValidContractPaymentDate(invoice.dueDate)) return null;
    if (invoice.dueDate === today) return { key: 'due', label: 'Recordatorio: vencimiento hoy' };
    if (addContractDays(invoice.dueDate, 3) === today) {
        return { key: 'overdue-3', label: 'Recordatorio: factura vencida hace 3 días' };
    }
    if (addContractDays(invoice.dueDate, 7) === today) {
        return { key: 'overdue-7', label: 'Recordatorio: factura vencida hace 7 días' };
    }
    return null;
}

async function saveInvoiceReminderRecord(session, key, value, ignoreDuplicate = false) {
    return companyRequest(session, 'facturapro_settings', 'on_conflict=empresa_id,key', {
        method: 'POST',
        prefer: ignoreDuplicate
            ? 'resolution=ignore-duplicates,return=representation'
            : 'resolution=merge-duplicates,return=minimal',
        body: { key, value }
    });
}

async function sendInvoiceReminder(session, invoice, issuer, event) {
    const key = `invoice-reminder:${invoice.id}:${event.key}`;
    const attemptedAt = new Date().toISOString();
    const record = {
        invoiceId: invoice.id,
        eventKey: event.key,
        label: event.label,
        status: 'pending',
        attemptedAt
    };
    const inserted = await saveInvoiceReminderRecord(session, key, record, true);
    if (!inserted.length) return { sent: false, duplicate: true };
    try {
        const response = await sendInvoiceEmail(invoice, issuer, { reminderLabel: event.label });
        await saveInvoiceReminderRecord(session, key, {
            ...record,
            status: 'sent',
            sentAt: new Date().toISOString(),
            providerId: typeof response?.id === 'string' ? response.id.slice(0, 200) : ''
        });
        return { sent: true };
    } catch (error) {
        await saveInvoiceReminderRecord(session, key, {
            ...record,
            status: 'failed',
            failedAt: new Date().toISOString(),
            error: error.message.slice(0, 300)
        });
        throw error;
    }
}

async function getInvoiceReminderHistory(session, invoices) {
    const reminderRows = await getSettingsRowsByPrefix('invoice-reminder:', session);
    const remindersByInvoice = new Map();
    for (const row of reminderRows) {
        const invoiceId = row.value?.invoiceId;
        if (typeof invoiceId !== 'string') continue;
        const reminders = remindersByInvoice.get(invoiceId) || [];
        reminders.push(row.value);
        remindersByInvoice.set(invoiceId, reminders);
    }
    return invoices.map(invoice => ({
        ...invoice,
        reminders: (remindersByInvoice.get(invoice.id) || [])
            .sort((a, b) => String(a.attemptedAt).localeCompare(String(b.attemptedAt)))
    }));
}

async function executeInvoiceRemindersForCompany(today, companyId, issuer) {
    const session = { companyId, system: true };
    const invoices = await listInvoices(session);
    const result = { sent: 0, skipped: 0, failed: [] };
    for (const invoice of invoices) {
        if (invoice.status !== 'Pendiente') continue;
        const event = getInvoiceReminderEvent(invoice, today);
        if (!event ||
            (event.key === 'due' && invoice.date === today) ||
            (event.key === 'due' && invoice.automaticContract?.email?.sentAt?.slice(0, 10) === today)) {
            continue;
        }
        try {
            const outcome = await sendInvoiceReminder(session, invoice, issuer, event);
            if (outcome.sent) result.sent++;
            else result.skipped++;
        } catch (error) {
            const failure = {
                invoiceId: invoice.id,
                number: invoice.number,
                event: event.key,
                message: error.message.slice(0, 300)
            };
            result.failed.push(failure);
            console.error('Invoice payment reminder failed:', failure);
        }
    }
    return result;
}

function getAutomaticInvoiceIdentity(contractId, dueDate) {
    const digest = createHash('sha256').update(`${contractId}:${dueDate}`).digest('hex');
    return {
        id: `contract_invoice_${digest.slice(0, 40)}`
    };
}

function getClientInitials(clientName) {
    const ignoredWords = new Set([
        'A', 'AL', 'AND', 'COMPANY', 'CORP', 'CORPORATION', 'DE', 'DEL', 'EL',
        'INC', 'LA', 'LAS', 'LIMITED', 'LLC', 'LOS', 'LTD', 'OF', 'SA', 'S',
        'SAS', 'SRL', 'THE', 'Y'
    ]);
    const words = String(clientName || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase()
        .match(/[A-Z0-9]+/g) || [];
    const initials = words.filter(word => !ignoredWords.has(word)).map(word => word[0]).join('');
    return initials.slice(0, 12) || 'CLI';
}

async function getNextContractInvoiceNumber(session, clientName) {
    const sequence = await supabaseRequest(
        'rpc/facturapro_next_contract_invoice_number',
        '',
        {
            method: 'POST',
            body: { p_empresa_id: validateCompanyId(session.companyId) },
            ...(session.system ? {} : { accessToken: session.accessToken })
        }
    );
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
        throw new Error('Supabase devolvió un correlativo de factura inválido.');
    }
    return `C-FAC-${String(sequence).padStart(4, '0')}-${getClientInitials(clientName)}`;
}

async function ensureContractInvoiceNumber(session, invoice, contract = null) {
    const numberMatch = String(invoice.number || '').match(/^C-FAC-(\d+)-[A-Z0-9]+$/i);
    const shouldRenumber = !numberMatch || Number(numberMatch[1]) === 0;
    const paymentMethod = invoice.paymentMethod || contract?.paymentMethod || getInvoicePaymentMethod(invoice);
    if (!shouldRenumber && paymentMethod === invoice.paymentMethod) return invoice;
    const number = shouldRenumber
        ? await getNextContractInvoiceNumber(session, invoice.client?.name)
        : invoice.number;
    const updatedInvoice = { ...invoice, number, paymentMethod, updatedAt: new Date().toISOString() };
    await saveInvoice(session, updatedInvoice);
    return updatedInvoice;
}

async function normalizeContractInvoiceNumbers(session, invoices, contracts) {
    let normalized = invoices;
    const contractsById = new Map(contracts.map(contract => [contract.id, contract]));
    for (const invoice of invoices) {
        const match = String(invoice.number || '').match(/^C-FAC-0+-[A-Z0-9]+$/i);
        if (!match) continue;
        const contract = contractsById.get(invoice.automaticContract?.contractId);
        const updatedInvoice = await ensureContractInvoiceNumber(
            session,
            invoice,
            contract
        );
        normalized = normalized.map(item => item.id === updatedInvoice.id ? updatedInvoice : item);
    }
    return normalized;
}

async function createContractInvoice(contract, charge, date, catalogClient, session) {
    const amount = Number(charge.amount ?? contract.defaultChargeAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
        const error = new Error('El período no tiene un monto válido configurado.');
        error.status = 409;
        throw error;
    }
    const identity = getAutomaticInvoiceIdentity(contract.id, charge.dueDate);
    const clientName = catalogClient?.name || contract.clientName;
    return {
        ...validateInvoice({
            id: identity.id,
            number: await getNextContractInvoiceNumber(session, clientName),
            status: charge.paidAt ? 'Pagada' : 'Pendiente',
            date,
            dueDate: charge.dueDate,
            title: contract.invoiceTitle || 'Factura de contrato',
            paymentTerms: `Contrato recurrente · cada ${contract.billingIntervalDays} días`,
            paymentMethod: contract.paymentMethod || '',
            client: {
                name: clientName,
                ruc: catalogClient?.ruc || contract.clientRuc || '',
                dv: catalogClient?.dv || contract.clientDv || '',
                phone: catalogClient?.phone || contract.clientPhone || '',
                email: catalogClient ? catalogClient.email : contract.clientEmail || '',
                address: catalogClient?.address || contract.clientAddress || ''
            },
            items: [{
                id: `contract-item-${contract.id}`.slice(0, 100),
                qty: 1,
                description: contract.description,
                price: amount,
                itbms: contract.billItbms !== false
            }],
            discountType: 'none',
            discountValue: 0,
            notes: contract.notes || ''
        }),
        automaticContract: {
            contractId: contract.id,
            dueDate: charge.dueDate,
            email: { status: contract.sendInvoiceEmail ? 'pending' : 'disabled' }
        }
    };
}

async function executeContractInvoiceAutomationForCompany(today, companyId) {
    const session = { companyId, system: true };
    const [contracts, invoices, clients, issuer] = await Promise.all([
        listContracts(session),
        listInvoices(session),
        getClients(session),
        getIssuer(session)
    ]);
    const invoiceById = new Map(invoices.map(invoice => [invoice.id, invoice]));
    const result = {
        created: 0,
        emailed: 0,
        reminders: { sent: 0, skipped: 0 },
        failed: []
    };
    for (const contract of contracts) {
        if (!contract.generateInvoices || !contract.collectionStartedAt) continue;
        const dueCharges = new Map((contract.charges || [])
            .filter(charge => charge.dueDate <= today)
            .map(charge => [charge.dueDate, charge]));
        if (contract.nextChargeDate && contract.nextChargeDate <= today &&
            !dueCharges.has(contract.nextChargeDate)) {
            dueCharges.set(contract.nextChargeDate, {
                dueDate: contract.nextChargeDate,
                amount: contract.defaultChargeAmount,
                paidAt: ''
            });
        }
        for (const charge of dueCharges.values()) {
            try {
                const amount = Number(charge.amount ?? contract.defaultChargeAmount);
                if (!Number.isFinite(amount) || amount <= 0) {
                    throw new Error('El período no tiene un monto válido configurado.');
                }
                const identity = getAutomaticInvoiceIdentity(contract.id, charge.dueDate);
                let invoice = invoiceById.get(identity.id);
                if (!invoice) {
                    const catalogClient = clients.find(client => client.id === contract.clientId);
                    invoice = await createContractInvoice(
                        contract,
                        charge,
                        today,
                        catalogClient,
                        session
                    );
                    await saveInvoice(session, invoice);
                    invoiceById.set(invoice.id, invoice);
                    result.created++;
                } else if (invoice.automaticContract?.contractId !== contract.id ||
                    invoice.automaticContract?.dueDate !== charge.dueDate) {
                    throw new Error('El identificador de factura automática está asociado a otro origen.');
                }
                if (invoice.automaticContract.email.status !== 'sent') {
                    invoice = await ensureContractInvoiceNumber(
                        session,
                        invoice,
                        contract
                    );
                    invoiceById.set(invoice.id, invoice);
                }

                if (!contract.sendInvoiceEmail) continue;
                if (invoice.automaticContract.email.status === 'sent') continue;
                const sentInvoice = await sendInvoiceWithStatus(invoice, issuer, session);
                invoiceById.set(invoice.id, sentInvoice);
                result.emailed++;
            } catch (error) {
                const failure = {
                    contractId: contract.id,
                    dueDate: charge.dueDate,
                    message: error.message.slice(0, 300)
                };
                result.failed.push(failure);
                console.error('Automatic contract invoice failed:', failure);
            }
        }
    }
    const reminderResult = await executeInvoiceRemindersForCompany(today, companyId, issuer);
    result.reminders = { sent: reminderResult.sent, skipped: reminderResult.skipped };
    result.failed.push(...reminderResult.failed);
    return result;
}

async function executeContractInvoiceAutomation(today) {
    const companies = await supabaseRequest('facturapro_companies', 'select=id');
    const total = { created: 0, emailed: 0, reminders: { sent: 0, skipped: 0 }, failed: [] };
    for (const company of companies) {
        try {
            const result = await executeContractInvoiceAutomationForCompany(today, company.id);
            total.created += result.created;
            total.emailed += result.emailed;
            total.reminders.sent += result.reminders.sent;
            total.reminders.skipped += result.reminders.skipped;
            total.failed.push(...result.failed.map(failure => ({ ...failure, companyId: company.id })));
        } catch (error) {
            const failure = { companyId: company.id, message: error.message.slice(0, 300) };
            total.failed.push(failure);
            console.error('Automatic contract invoice company failed:', failure);
        }
    }
    return total;
}

async function processContractInvoiceAutomation(today = getCurrentPanamaDate()) {
    if (contractAutomationRun) return contractAutomationRun;
    contractAutomationRun = executeContractInvoiceAutomation(today);
    try {
        return await contractAutomationRun;
    } finally {
        contractAutomationRun = null;
    }
}

async function getContractDetails(session, contract) {
    const [payments, charges] = await Promise.all([
        getContractPayments(session, contract.id),
        getContractCharges(session, contract.id)
    ]);
    return {
        ...contract,
        startDate: getContractStartDate(contract),
        endDate: getContractEndDate(contract),
        collectionStartedAt: getContractActivationDate(contract),
        billingIntervalDays: contract.billingIntervalDays || 30,
        defaultChargeAmount: contract.defaultChargeAmount ?? contract.monthlyAmount ?? null,
        generateInvoices: contract.generateInvoices === true,
        sendInvoiceEmail: contract.sendInvoiceEmail === true,
        billItbms: contract.billItbms !== false,
        payments: payments.map(({ month, paidAt }) => ({ month, paidAt })),
        charges: charges.map(({ dueDate, amount, paidAt }) => ({ dueDate, amount, paidAt })),
        nextChargeDate: getNextChargeDueDate(contract, charges)
    };
}

async function listContracts(session) {
    const [contractRows, payments, charges] = await Promise.all([
        getSettingsRowsByPrefix('contract:', session),
        getContractPayments(session),
        getContractCharges(session)
    ]);
    const paymentsByContract = new Map();
    for (const payment of payments) {
        const contractPayments = paymentsByContract.get(payment.contractId) || [];
        contractPayments.push({ month: payment.month, paidAt: payment.paidAt });
        paymentsByContract.set(payment.contractId, contractPayments);
    }
    const chargesByContract = new Map();
    for (const charge of charges) {
        const contractCharges = chargesByContract.get(charge.contractId) || [];
        contractCharges.push({ dueDate: charge.dueDate, amount: charge.amount, paidAt: charge.paidAt });
        chargesByContract.set(charge.contractId, contractCharges);
    }
    return contractRows.map(row => {
        const id = row.key.slice('contract:'.length);
        const contract = row.value;
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id) || !contract ||
            typeof contract !== 'object' || Array.isArray(contract)) {
            throw new Error('Los datos de un contrato guardado no son válidos.');
        }
        return {
            ...contract,
            id,
            startDate: getContractStartDate(contract),
            endDate: getContractEndDate(contract),
            collectionStartedAt: getContractActivationDate(contract),
            billingIntervalDays: contract.billingIntervalDays || 30,
            defaultChargeAmount: contract.defaultChargeAmount ?? contract.monthlyAmount ?? null,
            generateInvoices: contract.generateInvoices === true,
            sendInvoiceEmail: contract.sendInvoiceEmail === true,
            billItbms: contract.billItbms !== false,
            payments: (paymentsByContract.get(id) || []).sort((a, b) => a.month.localeCompare(b.month)),
            charges: (chargesByContract.get(id) || []).sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
            nextChargeDate: getNextChargeDueDate(contract, chargesByContract.get(id) || [])
        };
    }).sort((a, b) => a.clientName.localeCompare(b.clientName, 'es'));
}

async function listInvoices(session) {
    const invoices = [];
    for (let offset = 0; ; offset += 1000) {
        const rows = await companyRequest(
            session,
            'facturapro_invoices',
            `select=payload&order=updated_at.desc&limit=1000&offset=${offset}`
        );
        invoices.push(...rows.map(row => row.payload));
        if (rows.length < 1000) return invoices;
    }
}

async function getInvoice(session, id) {
    const rows = await companyRequest(
        session,
        'facturapro_invoices',
        `select=payload&id=eq.${encodeURIComponent(id)}&limit=1`
    );
    return rows[0]?.payload || null;
}

async function saveInvoice(session, invoice) {
    await companyRequest(session, 'facturapro_invoices', 'on_conflict=empresa_id,id', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: {
            id: invoice.id,
            number: invoice.number,
            payload: invoice,
            updated_at: invoice.updatedAt
        }
    });
}

async function saveInvoices(session, invoices) {
    if (!invoices.length) return;
    await companyRequest(session, 'facturapro_invoices', 'on_conflict=empresa_id,id', {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=minimal',
        body: invoices.map(invoice => ({
            id: invoice.id,
            number: invoice.number,
            payload: invoice,
            updated_at: invoice.updatedAt
        }))
    });
}

async function deleteInvoice(session, id) {
    const rows = await companyRequest(
        session,
        'facturapro_invoices',
        `id=eq.${encodeURIComponent(id)}&select=id`,
        { method: 'DELETE', prefer: 'return=representation' }
    );
    return rows.length > 0;
}

async function issueSession(request, response) {
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + sessionDurationMs);
    await supabaseRequest('facturapro_sessions', '', {
        method: 'POST',
        prefer: 'return=minimal',
        body: {
            token_hash: createHash('sha256').update(token).digest('hex'),
            expires_at: expiresAt.toISOString()
        }
    });
    await supabaseRequest(
        'facturapro_sessions',
        `expires_at=lt.${encodeURIComponent(now.toISOString())}`,
        { method: 'DELETE', prefer: 'return=minimal' }
    );
    response.setHeader('Set-Cookie', sessionCookie(token, sessionDurationMs / 1000, isSecureRequest(request)));
}

async function deleteSession(tokenHash) {
    await supabaseRequest(
        'facturapro_sessions',
        `token_hash=eq.${tokenHash}`,
        { method: 'DELETE', prefer: 'return=minimal' }
    );
}

function getLoginAttemptKey(username) {
    return createHash('sha256').update(username.toLowerCase()).digest('hex');
}

async function checkLoginRate(attemptKey) {
    const blocked = await supabaseRequest('rpc/facturapro_login_is_blocked', '', {
        method: 'POST',
        body: { p_attempt_key: attemptKey }
    });
    if (blocked === true) {
        const error = new Error('Demasiados intentos. Espera 15 minutos antes de volver a intentarlo.');
        error.status = 429;
        throw error;
    }
}

async function recordLoginFailure(attemptKey) {
    await supabaseRequest('rpc/facturapro_login_failure', '', {
        method: 'POST',
        body: { p_attempt_key: attemptKey }
    });
}

async function clearLoginFailures(attemptKey) {
    await supabaseRequest('rpc/facturapro_login_success', '', {
        method: 'POST',
        body: { p_attempt_key: attemptKey }
    });
}

async function provisionCompanyAccount(companyName, email, plan = 'basic') {
    if (!['basic', 'professional', 'enterprise'].includes(plan)) {
        const error = new Error('El plan de la empresa no es válido.');
        error.status = 400;
        throw error;
    }
    const companyId = await createSupabaseCompany(companyName, plan);
    let invitedUser;
    try {
        const inviteResult = await inviteSupabaseAuthUser(email);
        invitedUser = inviteResult.user || inviteResult;
        if (!invitedUser?.id) throw new Error('Supabase Auth no devolvió el identificador del usuario invitado.');
        await addCompanyMembership(invitedUser.id, companyId, email, 'owner');
    } catch (error) {
        if (invitedUser?.id) await deleteSupabaseAuthUser(invitedUser.id);
        await deleteCompany(companyId);
        throw error;
    }
    return { company: { id: companyId, name: companyName, plan }, ownerEmail: email };
}

async function verifyPaymentIntegration(companyId, token) {
    if (!token) {
        const error = new Error('Token de integración requerido.');
        error.status = 401;
        throw error;
    }
    const integration = await getPaymentIntegration(companyId);
    const expectedHash = typeof integration?.tokenHash === 'string' ? integration.tokenHash : '';
    if (!expectedHash) {
        const error = new Error('La empresa no tiene un token de integración configurado. Genera uno en FacturaPro.');
        error.status = 401;
        throw error;
    }
    const providedHash = createHash('sha256').update(token).digest('hex');
    const expectedBuffer = Buffer.from(expectedHash, 'hex');
    const providedBuffer = Buffer.from(providedHash, 'hex');
    if (expectedBuffer.length !== providedBuffer.length ||
        !timingSafeEqual(expectedBuffer, providedBuffer)) {
        const error = new Error('Token de integración no válido.');
        error.status = 401;
        throw error;
    }
    const companyRows = await supabaseRequest(
        'facturapro_companies',
        `select=id,name,plan&id=eq.${encodeURIComponent(companyId)}&limit=1`
    );
    if (!companyRows.length) {
        const error = new Error('La empresa no existe.');
        error.status = 404;
        throw error;
    }
    return companyRows[0];
}

async function listPaymentLinks() {
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
        const page = await supabaseRequest(
            'facturapro_settings',
            `select=empresa_id,key,value&key=like.${encodeURIComponent('payment-link:%')}&limit=1000&offset=${offset}`
        );
        rows.push(...page);
        if (page.length < 1000) break;
    }
    const companies = await supabaseRequest('facturapro_companies', 'select=id,name&limit=1000');
    const companyNames = new Map(companies.map(company => [company.id, company.name]));
    return rows.map(row => ({
        companyId: row.empresa_id,
        companyName: companyNames.get(row.empresa_id) || row.empresa_id,
        service: typeof row.value?.service === 'string' ? row.value.service : String(row.key).slice('payment-link:'.length),
        linkedAt: typeof row.value?.linkedAt === 'string' ? row.value.linkedAt : '',
        lastSeenAt: typeof row.value?.lastSeenAt === 'string' ? row.value.lastSeenAt : ''
    })).sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
}

const serviceContractPrefix = 'service-contract:';
const serviceInvoicePrefix = 'service-invoice:';
const SERVICE_APPS = ['Cenit', 'FacturaPro', 'Nexo', 'SGC', 'Otro'];
const SERVICE_CONTRACT_STATUSES = ['Borrador', 'Enviado', 'Activo', 'Finalizado', 'Cancelado'];
const SERVICE_INVOICE_STATUSES = ['Pendiente', 'Pagada', 'Vencida', 'Anulada'];

async function getSettingValue(companyId, key) {
    const rows = await supabaseRequest(
        'facturapro_settings',
        `select=key,value&empresa_id=eq.${encodeURIComponent(companyId)}&key=eq.${encodeURIComponent(key)}&limit=1`
    );
    return rows[0]?.value || null;
}

async function saveSettingValue(companyId, key, value) {
    await companyRequest({ companyId, system: true }, 'facturapro_settings', 'on_conflict=empresa_id,key', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: { key, value }
    });
}

async function listServiceRecords(prefix) {
    const rows = [];
    for (let offset = 0; ; offset += 1000) {
        const page = await supabaseRequest(
            'facturapro_settings',
            `select=empresa_id,key,value&key=like.${encodeURIComponent(`${prefix}%`)}&limit=1000&offset=${offset}`
        );
        rows.push(...page);
        if (page.length < 1000) break;
    }
    return rows;
}

async function listServiceContracts() {
    const rows = await listServiceRecords(serviceContractPrefix);
    return rows.map(row => ({
        ...(row.value && typeof row.value === 'object' ? row.value : {}),
        id: String(row.key).slice(serviceContractPrefix.length),
        companyId: row.empresa_id
    })).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function listServiceInvoices() {
    const [rows, noteRows, receiptRows] = await Promise.all([
        listServiceRecords(serviceInvoicePrefix),
        listServiceRecords('contract-invoice-note:'),
        listServiceRecords('contract-invoice-receipt:')
    ]);
    const notes = new Map(noteRows.map(row => [String(row.key).slice('contract-invoice-note:'.length), row.value]));
    const receipts = new Map(receiptRows.map(row => [String(row.key).slice('contract-invoice-receipt:'.length), row.value]));
    return rows.map(row => {
        const id = String(row.key).slice(serviceInvoicePrefix.length);
        return {
            ...(row.value && typeof row.value === 'object' ? row.value : {}),
            id,
            companyId: row.empresa_id,
            correction: typeof notes.get(id)?.message === 'string' ? notes.get(id).message : '',
            receiptName: typeof receipts.get(id)?.fileName === 'string' ? receipts.get(id).fileName : ''
        };
    }).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

async function getCompanyOwnerEmail(companyId) {
    const rows = await supabaseRequest(
        'facturapro_memberships',
        `select=email&empresa_id=eq.${encodeURIComponent(companyId)}&role=eq.owner&limit=1`
    );
    return rows[0]?.email || '';
}

function validateServiceContract(input, companyName) {
    const fail = message => {
        const error = new Error(message);
        error.status = 400;
        throw error;
    };
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Los datos del contrato no son válidos.');
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > 120) fail('El título del contrato es obligatorio (máximo 120 caracteres).');
    const amount = Number(input.amount);
    const roundedAmount = Math.round(amount * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000 || Math.abs(amount - roundedAmount) > 1e-8) {
        fail('El monto del contrato no es válido.');
    }
    const startDate = typeof input.startDate === 'string' ? input.startDate.trim() : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) fail('La fecha de inicio no es válida.');
    const endDate = typeof input.endDate === 'string' ? input.endDate.trim() : '';
    if (endDate && !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) fail('La fecha de fin no es válida.');
    const clientEmail = typeof input.clientEmail === 'string' ? input.clientEmail.trim().toLowerCase() : '';
    if (clientEmail && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail) || clientEmail.length > 254)) {
        fail('El correo del cliente no es válido.');
    }
    const rawApps = Array.isArray(input.apps)
        ? input.apps
        : typeof input.app === 'string' && input.app
            ? input.app.split('·').map(value => value.trim()).filter(Boolean)
            : [];
    const apps = [...new Set(rawApps
        .filter(value => typeof value === 'string')
        .map(value => value.trim())
        .filter(Boolean))].slice(0, 10);
    if (!apps.length) fail('Selecciona al menos un servicio.');
    if (apps.some(value => value.length > 40)) fail('El nombre de un servicio es demasiado largo.');
    const rawMethods = Array.isArray(input.paymentMethods) ? input.paymentMethods : [];
    const paymentMethods = [...new Set(rawMethods
        .filter(value => typeof value === 'string')
        .map(value => value.trim())
        .filter(Boolean))].slice(0, 10);
    if (paymentMethods.length !== new Set(rawMethods.map(value => typeof value === 'string' ? value.trim() : value)).size) {
        fail('Los métodos de pago no son válidos.');
    }
    if (paymentMethods.some(value => value.length > 60)) fail('El nombre de un método de pago es demasiado largo.');
    return {
        companyName,
        apps,
        app: apps.join(' · '),
        paymentMethods,
        title,
        amount: roundedAmount,
        currency: ['USD', 'COP', 'MXN', 'EUR'].includes(input.currency) ? input.currency : 'USD',
        billingCycle: input.billingCycle === 'Anual' ? 'Anual' : 'Mensual',
        startDate,
        endDate,
        description: typeof input.description === 'string' ? input.description.trim().slice(0, 2000) : '',
        clauses: typeof input.clauses === 'string' ? input.clauses.trim().slice(0, 4000) : '',
        clientEmail
    };
}

async function createServiceContractShareToken(companyId, contractId) {
    const session = { companyId, system: true };
    const rows = await getSettingsRowsByPrefix(contractSharePrefix, session);
    const existing = rows.find(row => row.value?.contractId === contractId && row.value?.kind === 'service');
    if (existing) return existing.key.slice(contractSharePrefix.length);
    const token = randomBytes(24).toString('base64url');
    await saveSettingValue(companyId, `${contractSharePrefix}${token}`, {
        contractId,
        kind: 'service',
        createdAt: new Date().toISOString()
    });
    return token;
}

async function handleApi(request, response, url) {
    const method = request.method;
    const path = url.pathname;
    if (path === '/api/payment-intake' || path === '/api/payment-link') {
        response.setHeader('Access-Control-Allow-Origin', '*');
        response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        if (method === 'OPTIONS') {
            response.statusCode = 204;
            response.end();
            return;
        }
    }
    if (method === 'GET' && path === '/api/auth/status') {
        const [admin, session, companies, legacyCompany, legacyOwners] = await Promise.all([
            getAdmin(),
            getSupabaseSession(request, response),
            supabaseRequest('facturapro_companies', 'select=id&limit=2'),
            supabaseRequest('facturapro_companies', 'select=id&id=eq.legacy-company&limit=1'),
            supabaseRequest(
                'facturapro_memberships',
                `select=user_id&empresa_id=eq.${encodeURIComponent('legacy-company')}&role=eq.owner&limit=1`
            )
        ]);
        return jsonResponse(response, 200, {
            setupRequired: !admin && !companies.length,
            migrationRequired: Boolean(
                admin && legacyCompany.length && !legacyOwners.length && !session
            ),
            allowedLoginEmail: allowedLoginEmails.size === 1 ? [...allowedLoginEmails][0] : '',
            authenticated: Boolean(session)
        });
    }
    if ((method === 'POST' && ['/api/auth/setup', '/api/auth/migrate', '/api/auth/login'].includes(path)) ||
        (method === 'POST' && path === '/api/auth/logout') ||
        (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && path.startsWith('/api/') && path !== '/api/payment-intake' && path !== '/api/payment-link')) {
        checkOrigin(request);
    }
    if (method === 'POST' && path === '/api/auth/setup') {
        const companies = await supabaseRequest('facturapro_companies', 'select=id&limit=1');
        if (companies.length) return jsonResponse(response, 409, { error: 'La configuración inicial ya fue completada.' });
        const body = await readJson(request);
        const providedToken = typeof body.setupToken === 'string' ? Buffer.from(body.setupToken) : Buffer.alloc(0);
        const expectedToken = Buffer.from(setupToken);
        const tokenValid = !setupTokenUsed && Date.now() < setupTokenExpiresAt &&
            providedToken.length === expectedToken.length && timingSafeEqual(providedToken, expectedToken);
        if (!tokenValid) {
            return jsonResponse(response, 403, { error: 'El código de configuración es incorrecto o expiró. Reinicia el servidor para obtener otro.' });
        }
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const companyName = typeof body.companyName === 'string' ? body.companyName.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return jsonResponse(response, 400, { error: 'Ingresa un correo electrónico válido.' });
        }
        if (!isAllowedLoginEmail(email)) {
            return jsonResponse(response, 403, { error: 'El acceso está limitado al correo autorizado.' });
        }
        if (companyName.length < 2 || companyName.length > 200) {
            return jsonResponse(response, 400, { error: 'El nombre de la empresa debe tener entre 2 y 200 caracteres.' });
        }
        if (password.length < 12 || password.length > 128) {
            return jsonResponse(response, 400, { error: 'La contraseña debe tener entre 12 y 128 caracteres.' });
        }
        let authUser;
        let companyId;
        try {
            authUser = await createSupabaseAuthUser(email, password);
            companyId = await createSupabaseCompany(companyName);
            await addCompanyMembership(authUser.id, companyId, email);
        } catch (error) {
            if (authUser?.id) await deleteSupabaseAuthUser(authUser.id);
            throw error;
        }
        setupTokenUsed = true;
        const auth = await authenticateSupabaseUser(email, password);
        setAuthCookies(response, auth, isSecureRequest(request));
        return jsonResponse(response, 201, { authenticated: true });
    }
    if (method === 'POST' && path === '/api/auth/migrate') {
        const body = await readJson(request);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const companyName = typeof body.companyName === 'string' ? body.companyName.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const attemptKey = getLoginAttemptKey(username);
        await checkLoginRate(attemptKey);
        const existingOwnerMembership = await supabaseRequest(
            'facturapro_memberships',
            `select=user_id&empresa_id=eq.${encodeURIComponent('legacy-company')}&role=eq.owner&limit=1`
        );
        if (existingOwnerMembership.length) {
            return jsonResponse(response, 409, { error: 'La cuenta anterior ya fue migrada. Inicia sesión con tu correo.' });
        }
        const admin = await getAdmin();
        if (!admin) return jsonResponse(response, 409, { error: 'No se encontró una cuenta anterior para migrar.' });
        const candidate = await scrypt(password, admin.salt, 64);
        const expected = Buffer.from(admin.password_hash, 'hex');
        if (username.toLowerCase() !== admin.username.toLowerCase() ||
            candidate.length !== expected.length || !timingSafeEqual(candidate, expected)) {
            await recordLoginFailure(attemptKey);
            return jsonResponse(response, 401, { error: 'Usuario o contraseña anteriores incorrectos.' });
        }
        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return jsonResponse(response, 400, { error: 'Ingresa un correo electrónico válido para Supabase Auth.' });
        }
        if (!isAllowedLoginEmail(email)) {
            return jsonResponse(response, 403, { error: 'El acceso está limitado al correo autorizado.' });
        }
        if (companyName.length < 2 || companyName.length > 200) {
            return jsonResponse(response, 400, { error: 'El nombre de la empresa debe tener entre 2 y 200 caracteres.' });
        }
        let authUser;
        try {
            authUser = await createSupabaseAuthUser(email, password);
            const companyRows = await supabaseRequest(
                'facturapro_companies',
                `select=id&id=eq.${encodeURIComponent('legacy-company')}&limit=1`
            );
            if (!companyRows.length) throw new Error('No se encontró la empresa con los datos actuales para migrar.');
            await supabaseRequest('facturapro_companies', `id=eq.${encodeURIComponent('legacy-company')}`, {
                method: 'PATCH',
                prefer: 'return=minimal',
                body: { name: companyName }
            });
            await addCompanyMembership(authUser.id, 'legacy-company', email);
        } catch (error) {
            if (authUser?.id) await deleteSupabaseAuthUser(authUser.id);
            throw error;
        }
        await clearLoginFailures(attemptKey);
        const auth = await authenticateSupabaseUser(email, password);
        setAuthCookies(response, auth, isSecureRequest(request));
        return jsonResponse(response, 200, { authenticated: true, migrated: true });
    }
    if (method === 'POST' && path === '/api/auth/login') {
        const body = await readJson(request);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const attemptKey = getLoginAttemptKey(email);
        await checkLoginRate(attemptKey);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            await recordLoginFailure(attemptKey);
            return jsonResponse(response, 401, { error: 'Correo o contraseña incorrectos.' });
        }
        let auth;
        try {
            auth = await authenticateSupabaseUser(email, password);
        } catch (error) {
            if (error.status === 400 || error.status === 401) {
                await recordLoginFailure(attemptKey);
                return jsonResponse(response, 401, { error: 'Correo o contraseña incorrectos.' });
            }
            throw error;
        }
        const memberships = await supabaseRequest(
            'facturapro_memberships',
            `select=empresa_id&user_id=eq.${encodeURIComponent(auth.user.id)}&limit=1`,
            { accessToken: auth.access_token }
        );
        if (!memberships.length) {
            await authRequest('logout', { method: 'POST', accessToken: auth.access_token }).catch(() => {});
            return jsonResponse(response, 403, { error: 'La cuenta todavía no está asignada a una empresa.' });
        }
        if (memberships.length > 1) {
            return jsonResponse(response, 403, { error: 'La cuenta tiene varias empresas asignadas y requiere selección de empresa.' });
        }
        await clearLoginFailures(attemptKey);
        setAuthCookies(response, auth, isSecureRequest(request));
        return jsonResponse(response, 200, { authenticated: true });
    }
    if (method === 'POST' && path === '/api/auth/logout') {
        const session = await getSupabaseSession(request, response);
        if (session) {
            await authRequest('logout', { method: 'POST', accessToken: session.accessToken }).catch(() => {});
        }
        clearAuthCookies(response, isSecureRequest(request));
        return jsonResponse(response, 200, { authenticated: false });
    }
    if (method === 'POST' && path === '/api/auth/exchange') {
        const body = await readJson(request);
        if (typeof body.accessToken !== 'string' || typeof body.refreshToken !== 'string') {
            return jsonResponse(response, 400, { error: 'El enlace de invitación no contiene una sesión válida.' });
        }
        const user = await authRequest('user', { accessToken: body.accessToken });
        const memberships = await supabaseRequest(
            'facturapro_memberships',
            `select=empresa_id&user_id=eq.${encodeURIComponent(user.id)}&limit=1`,
            { accessToken: body.accessToken }
        );
        if (!memberships.length) {
            clearAuthCookies(response, isSecureRequest(request));
            return jsonResponse(response, 403, { error: 'La cuenta todavía no está asignada a una empresa.' });
        }
        setAuthCookies(response, {
            access_token: body.accessToken,
            refresh_token: body.refreshToken,
            expires_in: Number(body.expiresIn) || 3600
        }, isSecureRequest(request));
        return jsonResponse(response, 200, { authenticated: true });
    }
    if (method === 'GET' && path === '/api/cron/contracts') {
        const authorization = request.headers.authorization || '';
        const providedSecret = authorization.startsWith('Bearer ')
            ? Buffer.from(authorization.slice('Bearer '.length))
            : Buffer.alloc(0);
        const expectedSecret = Buffer.from(cronSecret);
        const secretValid = cronSecret.length >= 32 &&
            providedSecret.length === expectedSecret.length &&
            timingSafeEqual(providedSecret, expectedSecret);
        if (!secretValid) return jsonResponse(response, 401, { error: 'Autorización de tarea programada inválida.' });
        const result = await processContractInvoiceAutomation();
        return jsonResponse(response, result.failed.length ? 500 : 200, result);
    }
    if (method === 'GET' && path === '/api/cron/backup') {
        const authorization = request.headers.authorization || '';
        const providedSecret = authorization.startsWith('Bearer ')
            ? Buffer.from(authorization.slice('Bearer '.length))
            : Buffer.alloc(0);
        const expectedSecret = Buffer.from(cronSecret);
        const secretValid = cronSecret.length >= 32 &&
            providedSecret.length === expectedSecret.length &&
            timingSafeEqual(providedSecret, expectedSecret);
        if (!secretValid) return jsonResponse(response, 401, { error: 'Autorización de tarea programada inválida.' });
        const backup = await createDailyBackup();
        return jsonResponse(response, 200, { backup });
    }
    if (method === 'POST' && path === '/api/provision/companies') {
        if (provisioningToken.length < 32) {
            return jsonResponse(response, 503, { error: 'Configura FACTURAPRO_PROVISIONING_TOKEN antes de crear empresas.' });
        }
        const authorization = request.headers.authorization || '';
        const providedToken = authorization.startsWith('Bearer ')
            ? Buffer.from(authorization.slice('Bearer '.length))
            : Buffer.alloc(0);
        const expectedToken = Buffer.from(provisioningToken);
        if (providedToken.length !== expectedToken.length || !timingSafeEqual(providedToken, expectedToken)) {
            return jsonResponse(response, 401, { error: 'Autorización de aprovisionamiento inválida.' });
        }
        const body = await readJson(request);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const companyName = typeof body.companyName === 'string' ? body.companyName.trim() : '';
        const plan = body.plan ?? 'basic';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
            return jsonResponse(response, 400, { error: 'Ingresa un correo electrónico válido para el propietario.' });
        }
        if (!isAllowedLoginEmail(email)) {
            return jsonResponse(response, 403, { error: 'Solo se permite aprovisionar la cuenta autorizada.' });
        }
        if (companyName.length < 2 || companyName.length > 200) {
            return jsonResponse(response, 400, { error: 'El nombre de la empresa debe tener entre 2 y 200 caracteres.' });
        }
        const result = await provisionCompanyAccount(companyName, email, plan);
        return jsonResponse(response, 201, result);
    }

    if (method === 'GET' && path === '/api/contract-portal') {
        const token = url.searchParams.get('token') || '';
        const data = await getContractPortalData(token);
        if (!data) return jsonResponse(response, 404, { error: 'El enlace del contrato no es válido o expiró.' });
        return jsonResponse(response, 200, data);
    }
    if (method === 'POST' && path === '/api/contract-portal/action') {
        const body = await readJson(request);
        const share = await getContractShareByToken(typeof body.token === 'string' ? body.token : '');
        if (!share) return jsonResponse(response, 404, { error: 'El enlace del contrato no es válido o expiró.' });
        if (body.action === 'sign') {
            const signerName = typeof body.signerName === 'string' ? body.signerName.trim() : '';
            if (signerName.length < 3 || signerName.length > 120) {
                return jsonResponse(response, 400, { error: 'Escribe tu nombre completo (3 a 120 caracteres).' });
            }
            const forwardedSign = typeof request.headers['x-forwarded-for'] === 'string'
                ? request.headers['x-forwarded-for'].split(',')[0].trim()
                : '';
            if (!paymentRateAllowed('portal-sign', forwardedSign || request.socket?.remoteAddress || 'unknown')) {
                return jsonResponse(response, 429, { error: 'Espera un minuto antes de firmar de nuevo.' });
            }
            const signedAt = new Date().toISOString();
            await saveSettingValue(share.companyId, `contract-signature:${share.contractId}`, { name: signerName, signedAt });
            return jsonResponse(response, 200, { signed: true, signature: { name: signerName, signedAt } });
        }
        const invoiceId = typeof body.invoiceId === 'string' ? body.invoiceId.trim() : '';
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(invoiceId)) {
            return jsonResponse(response, 400, { error: 'Factura no válida.' });
        }
        const portalSession = { companyId: share.companyId, system: true };
        if (share.kind === 'service') {
            const rows = await getSettingsRowsByPrefix(serviceInvoicePrefix, portalSession);
            const row = rows.find(item => String(item.key).slice(serviceInvoicePrefix.length) === invoiceId);
            if (!row || row.value?.contractId !== share.contractId) {
                return jsonResponse(response, 404, { error: 'No se encontró la factura.' });
            }
        } else {
            const invoice = await getInvoice(portalSession, invoiceId);
            if (!invoice || invoice.automaticContract?.contractId !== share.contractId) {
                return jsonResponse(response, 404, { error: 'No se encontró la factura.' });
            }
        }
        const forwarded = typeof request.headers['x-forwarded-for'] === 'string'
            ? request.headers['x-forwarded-for'].split(',')[0].trim()
            : '';
        const action = body.action === 'correction' || body.action === 'receipt' ? body.action : '';
        if (!action) return jsonResponse(response, 400, { error: 'Acción no válida.' });
        if (!paymentRateAllowed(`portal-${action}`, forwarded || request.socket?.remoteAddress || 'unknown')) {
            return jsonResponse(response, 429, { error: 'Espera un minuto antes de enviar otra solicitud.' });
        }
        if (action === 'correction') {
            const message = typeof body.message === 'string' ? body.message.trim() : '';
            if (message.length < 5 || message.length > 1000) {
                return jsonResponse(response, 400, { error: 'Describe la corrección (5 a 1000 caracteres).' });
            }
            await saveSettingValue(share.companyId, `contract-invoice-note:${invoiceId}`, {
                message,
                createdAt: new Date().toISOString()
            });
            return jsonResponse(response, 200, { saved: true, correction: message });
        }
        if (action === 'receipt') {
            const fileName = typeof body.fileName === 'string' ? body.fileName.trim().slice(0, 255) : '';
            const contentType = typeof body.contentType === 'string' ? body.contentType : '';
            const contentBase64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : '';
            if (!fileName || !['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(contentType)) {
                return jsonResponse(response, 400, { error: 'Adjunta un PDF o una imagen válidos.' });
            }
            const fileBuffer = Buffer.from(contentBase64, 'base64');
            if (!fileBuffer.length || fileBuffer.length > 1_500_000) {
                return jsonResponse(response, 400, { error: 'El comprobante debe pesar como máximo 1.5 MB.' });
            }
            const uploadedAt = new Date().toISOString();
            await Promise.all([
                saveSettingValue(share.companyId, `contract-invoice-receipt:${invoiceId}`, { fileName, contentType, uploadedAt }),
                saveSettingValue(share.companyId, `contract-invoice-receipt-file:${invoiceId}`, { fileName, contentType, contentBase64 })
            ]);
            return jsonResponse(response, 200, { saved: true, receipt: { fileName, uploadedAt } });
        }
        return jsonResponse(response, 400, { error: 'Acción no válida.' });
    }
    if (method === 'POST' && path === '/api/payment-intake') {
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId.trim() : '';
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(companyId)) {
            return jsonResponse(response, 400, { error: 'ID de empresa no válido.' });
        }
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        try {
            await verifyPaymentIntegration(companyId, token);
        } catch (error) {
            return jsonResponse(response, error.status || 401, { error: error.message });
        }
        const forwarded = typeof request.headers['x-forwarded-for'] === 'string'
            ? request.headers['x-forwarded-for'].split(',')[0].trim()
            : '';
        if (!paymentRateAllowed('intake', forwarded || request.socket?.remoteAddress || 'unknown')) {
            return jsonResponse(response, 429, { error: 'Espera un minuto antes de enviar otro pago.' });
        }
        const amount = Number(body.amount);
        if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
            return jsonResponse(response, 400, { error: 'El monto del pago no es válido.' });
        }
        const paidAt = typeof body.paidAt === 'string' ? body.paidAt.trim() : '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(paidAt)) {
            return jsonResponse(response, 400, { error: 'La fecha del pago no es válida.' });
        }
        const clean = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
        const receiptContentBase64 = typeof body.receiptContentBase64 === 'string' ? body.receiptContentBase64 : '';
        const receiptContentType = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'].includes(body.receiptContentType)
            ? body.receiptContentType
            : '';
        let receiptFile = null;
        if (receiptContentBase64 && receiptContentType) {
            const fileBuffer = Buffer.from(receiptContentBase64, 'base64');
            if (!fileBuffer.length || fileBuffer.length > 1_500_000) {
                return jsonResponse(response, 400, { error: 'El comprobante debe pesar como máximo 1.5 MB.' });
            }
            receiptFile = {
                fileName: clean(body.receiptName, 255) || 'comprobante',
                contentType: receiptContentType,
                contentBase64: receiptContentBase64,
                uploadedAt: new Date().toISOString()
            };
        }
        const id = await savePaymentReport(companyId, {
            amount,
            currency: ['USD', 'COP', 'MXN', 'EUR'].includes(body.currency) ? body.currency : 'USD',
            paidAt,
            method: clean(body.method, 40) || 'Otro',
            reference: clean(body.reference, 80),
            note: clean(body.note, 160),
            receiptName: clean(body.receiptName, 255),
            source: clean(body.source, 40) || 'Sistema externo',
            reportedByName: clean(body.reportedByName, 120),
            status: 'Pendiente',
            createdAt: new Date().toISOString()
        });
        if (receiptFile) {
            await saveSettingValue(companyId, `payment-report-file:${id}`, receiptFile).catch(() => {});
        }
        return jsonResponse(response, 201, { id, status: 'Pendiente' });
    }
    if (method === 'POST' && path === '/api/payment-link') {
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId.trim() : '';
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(companyId)) {
            return jsonResponse(response, 400, { error: 'ID de empresa no válido.' });
        }
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        const service = typeof body.service === 'string' && body.service.trim()
            ? body.service.trim().slice(0, 40)
            : 'Servicio externo';
        let company;
        try {
            company = await verifyPaymentIntegration(companyId, token);
        } catch (error) {
            return jsonResponse(response, error.status || 401, { error: error.message });
        }
        const forwarded = typeof request.headers['x-forwarded-for'] === 'string'
            ? request.headers['x-forwarded-for'].split(',')[0].trim()
            : '';
        if (!paymentRateAllowed(`link-${companyId}-${service}`, forwarded || request.socket?.remoteAddress || 'unknown')) {
            return jsonResponse(response, 429, { error: 'Espera un minuto antes de vincular otro servicio.' });
        }
        const linkKey = `payment-link:${service}`;
        const existingRows = await supabaseRequest(
            'facturapro_settings',
            `select=value&empresa_id=eq.${encodeURIComponent(companyId)}&key=eq.${encodeURIComponent(linkKey)}&limit=1`
        );
        const linkedAt = typeof existingRows[0]?.value?.linkedAt === 'string'
            ? existingRows[0].value.linkedAt
            : new Date().toISOString();
        await companyRequest({ companyId, system: true }, 'facturapro_settings', 'on_conflict=empresa_id,key', {
            method: 'POST',
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: { key: linkKey, value: { service, linkedAt, lastSeenAt: new Date().toISOString() } }
        });
        return jsonResponse(response, 200, {
            linked: true,
            service,
            company: { id: company.id, name: company.name, plan: company.plan || 'basic' }
        });
    }

    const session = await getSupabaseSession(request, response);
    if (!session) return jsonResponse(response, 401, { error: 'Inicia sesión para continuar.' });

    if (method === 'PUT' && path === '/api/auth/password') {
        const body = await readJson(request);
        const password = typeof body.password === 'string' ? body.password : '';
        if (password.length < 12 || password.length > 128) {
            return jsonResponse(response, 400, { error: 'La contraseña debe tener entre 12 y 128 caracteres.' });
        }
        await authRequest('user', {
            method: 'PUT',
            accessToken: session.accessToken,
            body: { password }
        });
        return jsonResponse(response, 200, { updated: true });
    }
    if (method === 'GET' && path === '/api/team/members') {
        if (!['owner', 'admin'].includes(session.role)) {
            return jsonResponse(response, 403, { error: 'Solo el propietario o un administrador puede consultar el equipo.' });
        }
        const members = await supabaseRequest(
            'facturapro_memberships',
            `select=user_id,email,role,created_at&empresa_id=eq.${encodeURIComponent(session.companyId)}&order=created_at.asc`,
            { accessToken: session.accessToken }
        );
        return jsonResponse(response, 200, { members });
    }
    if (method === 'POST' && path === '/api/team/invitations') {
        if (!['owner', 'admin'].includes(session.role)) {
            return jsonResponse(response, 403, { error: 'Solo el propietario o un administrador puede invitar usuarios.' });
        }
        const body = await readJson(request);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
            return jsonResponse(response, 400, { error: 'Ingresa un correo electrónico válido.' });
        }
        const memberships = await supabaseRequest(
            'facturapro_memberships',
            `select=user_id&empresa_id=eq.${encodeURIComponent(session.companyId)}`,
            { accessToken: session.accessToken }
        );
        const userLimit = session.plan === 'basic' ? 3 : session.plan === 'professional' ? 10 : Infinity;
        if (memberships.length >= userLimit) {
            return jsonResponse(response, 409, { error: 'El plan de esta empresa alcanzó su límite de usuarios.' });
        }
        let inviteResult;
        try {
            inviteResult = await inviteSupabaseAuthUser(email, getRequestOrigin(request));
        } catch (error) {
            if (/already registered|already been registered|email exists/i.test(error.message)) {
                return jsonResponse(response, 409, { error: 'Ese correo ya tiene una cuenta. Pídele que inicie sesión o invítalo desde su empresa actual.' });
            }
            return jsonResponse(response, error.status || 502, { error: error.message });
        }
        const invitedUser = inviteResult.user || inviteResult;
        if (!invitedUser?.id) throw new Error('Supabase Auth no devolvió el identificador del usuario invitado.');
        await addCompanyMembership(invitedUser.id, session.companyId, email, 'member');
        return jsonResponse(response, 201, { invitation: { email, role: 'member' } });
    }
    if (method === 'POST' && path === '/api/team/invitations/resend') {
        if (!['owner', 'admin'].includes(session.role)) {
            return jsonResponse(response, 403, { error: 'Solo el propietario o un administrador puede reenviar invitaciones.' });
        }
        const body = await readJson(request);
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
            return jsonResponse(response, 400, { error: 'Ingresa un correo electrónico válido.' });
        }
        try {
            await inviteSupabaseAuthUser(email, getRequestOrigin(request));
        } catch (error) {
            if (/already registered|already been registered|email exists/i.test(error.message)) {
                return jsonResponse(response, 409, { error: 'Ese correo ya tiene cuenta: que inicie sesión o restablezca su contraseña.' });
            }
            return jsonResponse(response, error.status || 502, { error: error.message });
        }
        return jsonResponse(response, 200, { resent: true, email });
    }
    const teamMemberRoute = path.match(/^\/api\/team\/members\/([^/]+)$/);
    if (method === 'DELETE' && teamMemberRoute) {
        if (!['owner', 'admin'].includes(session.role)) {
            return jsonResponse(response, 403, { error: 'Solo el propietario o un administrador puede eliminar miembros.' });
        }
        const userId = decodeURIComponent(teamMemberRoute[1]);
        if (userId === session.userId) {
            return jsonResponse(response, 409, { error: 'No puedes eliminarte a ti mismo del equipo.' });
        }
        const rows = await supabaseRequest(
            'facturapro_memberships',
            `select=user_id,role&empresa_id=eq.${encodeURIComponent(session.companyId)}&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
            { accessToken: session.accessToken }
        );
        if (!rows.length) return jsonResponse(response, 404, { error: 'No se encontró el miembro.' });
        if (rows[0].role === 'owner') return jsonResponse(response, 409, { error: 'No se puede eliminar al propietario de la empresa.' });
        await supabaseRequest(
            'facturapro_memberships',
            `empresa_id=eq.${encodeURIComponent(session.companyId)}&user_id=eq.${encodeURIComponent(userId)}`,
            { method: 'DELETE', prefer: 'return=minimal', accessToken: session.accessToken }
        );
        return jsonResponse(response, 200, { deleted: true });
    }
    if (method === 'GET' && path === '/api/platform/payments') {
        requirePlatformAdmin(session);
        const [payments, links] = await Promise.all([listPaymentReports(), listPaymentLinks()]);
        return jsonResponse(response, 200, { payments, links });
    }
    if (method === 'GET' && path === '/api/platform/companies') {
        requirePlatformAdmin(session);
        const companies = await supabaseRequest('facturapro_companies', 'select=id,name,plan&limit=1000');
        return jsonResponse(response, 200, { companies });
    }
    if (method === 'POST' && path === '/api/platform/companies') {
        requirePlatformAdmin(session);
        const body = await readJson(request);
        const companyName = typeof body.name === 'string' ? body.name.trim() : '';
        const ownerEmail = typeof body.ownerEmail === 'string' ? body.ownerEmail.trim().toLowerCase() : '';
        const plan = ['basic', 'professional', 'enterprise'].includes(body.plan) ? body.plan : 'basic';
        if (companyName.length < 2 || companyName.length > 200) {
            return jsonResponse(response, 400, { error: 'El nombre de la empresa debe tener entre 2 y 200 caracteres.' });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail) || ownerEmail.length > 254) {
            return jsonResponse(response, 400, { error: 'Ingresa un correo válido para el propietario.' });
        }
        const result = await provisionCompanyAccount(companyName, ownerEmail, plan);
        return jsonResponse(response, 201, result);
    }
    const platformCompanyRoute = path.match(/^\/api\/platform\/companies\/([^/]+)$/);
    if (method === 'PATCH' && platformCompanyRoute) {
        requirePlatformAdmin(session);
        const companyId = decodeURIComponent(platformCompanyRoute[1]);
        const body = await readJson(request);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const plan = ['basic', 'professional', 'enterprise'].includes(body.plan) ? body.plan : '';
        if (name.length < 2 || name.length > 200) {
            return jsonResponse(response, 400, { error: 'El nombre de la empresa debe tener entre 2 y 200 caracteres.' });
        }
        if (!plan) return jsonResponse(response, 400, { error: 'El plan no es válido.' });
        const rows = await supabaseRequest(
            'facturapro_companies',
            `select=id&id=eq.${encodeURIComponent(companyId)}&limit=1`
        );
        if (!rows.length) return jsonResponse(response, 404, { error: 'No se encontró la empresa.' });
        await supabaseRequest('facturapro_companies', `id=eq.${encodeURIComponent(companyId)}`, {
            method: 'PATCH',
            prefer: 'return=minimal',
            body: { name, plan }
        });
        return jsonResponse(response, 200, { company: { id: companyId, name, plan } });
    }
    if (method === 'GET' && path === '/api/platform/contracts') {
        requirePlatformAdmin(session);
        const [contracts, invoices] = await Promise.all([listServiceContracts(), listServiceInvoices()]);
        return jsonResponse(response, 200, { contracts, invoices });
    }
    if (method === 'POST' && path === '/api/platform/contracts') {
        requirePlatformAdmin(session);
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId.trim() : '';
        const companyRows = await supabaseRequest(
            'facturapro_companies',
            `select=id,name&id=eq.${encodeURIComponent(companyId)}&limit=1`
        );
        if (!companyRows.length) return jsonResponse(response, 404, { error: 'No se encontró la empresa.' });
        const contract = validateServiceContract(body, companyRows[0].name);
        const id = randomBytes(10).toString('hex');
        const now = new Date().toISOString();
        const value = {
            ...contract,
            id,
            status: 'Borrador',
            createdAt: now,
            updatedAt: now,
            createdBy: session.email,
            sentAt: '',
            sentTo: ''
        };
        await saveSettingValue(companyId, `${serviceContractPrefix}${id}`, value);
        return jsonResponse(response, 201, { contract: { ...value, companyId } });
    }
    const platformContractRoute = path.match(/^\/api\/platform\/contracts\/([^/]+)$/);
    if (method === 'PATCH' && platformContractRoute) {
        requirePlatformAdmin(session);
        const contractId = decodeURIComponent(platformContractRoute[1]);
        if (!/^[a-f0-9]{20}$/.test(contractId)) return jsonResponse(response, 400, { error: 'Contrato no válido.' });
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId : '';
        const key = `${serviceContractPrefix}${contractId}`;
        const current = companyId ? await getSettingValue(companyId, key) : null;
        if (!current) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        const status = SERVICE_CONTRACT_STATUSES.includes(body.status) ? body.status : current.status;
        const paymentMethods = Array.isArray(body.paymentMethods)
            ? [...new Set(body.paymentMethods
                .filter(value => typeof value === 'string')
                .map(value => value.trim())
                .filter(Boolean))].slice(0, 10)
            : (Array.isArray(current.paymentMethods) ? current.paymentMethods : []);
        const value = { ...current, status, paymentMethods, updatedAt: new Date().toISOString() };
        await saveSettingValue(companyId, key, value);
        return jsonResponse(response, 200, { contract: { ...value, id: contractId, companyId } });
    }
    if (method === 'DELETE' && platformContractRoute) {
        requirePlatformAdmin(session);
        const contractId = decodeURIComponent(platformContractRoute[1]);
        if (!/^[a-f0-9]{20}$/.test(contractId)) return jsonResponse(response, 400, { error: 'Contrato no válido.' });
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId : '';
        if (!companyId) return jsonResponse(response, 400, { error: 'Indica la empresa del contrato.' });
        const key = `${serviceContractPrefix}${contractId}`;
        const current = await getSettingValue(companyId, key);
        if (!current) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        if (current.status !== 'Cancelado') {
            return jsonResponse(response, 409, { error: 'Solo se pueden eliminar contratos cancelados.' });
        }
        await companyRequest({ companyId, system: true }, 'facturapro_settings', `key=eq.${encodeURIComponent(key)}`, {
            method: 'DELETE',
            prefer: 'return=representation'
        });
        return jsonResponse(response, 200, { deleted: true });
    }
    const platformContractShareRoute = path.match(/^\/api\/platform\/contracts\/([^/]+)\/share$/);
    if (method === 'POST' && platformContractShareRoute) {
        requirePlatformAdmin(session);
        const contractId = decodeURIComponent(platformContractShareRoute[1]);
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId : '';
        const contract = companyId ? await getSettingValue(companyId, `${serviceContractPrefix}${contractId}`) : null;
        if (!contract) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        const token = await createServiceContractShareToken(companyId, contractId);
        return jsonResponse(response, 200, { token, url: contractPortalUrl(request, token) });
    }
    const platformContractEmailRoute = path.match(/^\/api\/platform\/contracts\/([^/]+)\/email$/);
    if (method === 'POST' && platformContractEmailRoute) {
        requirePlatformAdmin(session);
        const contractId = decodeURIComponent(platformContractEmailRoute[1]);
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId : '';
        const contract = companyId ? await getSettingValue(companyId, `${serviceContractPrefix}${contractId}`) : null;
        if (!contract) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        const recipient = contract.clientEmail || await getCompanyOwnerEmail(companyId);
        if (!recipient) {
            return jsonResponse(response, 400, { error: 'La empresa no tiene propietario con correo. Indica uno en el contrato.' });
        }
        const token = await createServiceContractShareToken(companyId, contractId);
        const shareUrl = contractPortalUrl(request, token);
        const issuer = await getIssuer({ companyId, system: true });
        const invoiceRows = await getSettingsRowsByPrefix(serviceInvoicePrefix, { companyId, system: true });
        const contractInvoices = invoiceRows
            .filter(row => row.value?.contractId === contractId)
            .map(row => ({
                number: row.value.invoiceNumber || '',
                title: `Contrato ${contract.title}`,
                dueDate: row.value.dueDate || '',
                status: row.value.status || 'Pendiente',
                totals: { grandTotal: Number(row.value.amount) || 0 }
            }));
        const emailContract = {
            ...contract,
            id: contractId,
            clientName: contract.companyName,
            billingIntervalDays: contract.billingCycle === 'Anual' ? 365 : 30,
            defaultChargeAmount: Number(contract.amount) || 0,
            nextChargeDate: ''
        };
        try {
            await sendContractEmail({ contract: emailContract, recipient, invoices: contractInvoices, issuer, shareUrl });
        } catch (error) {
            return jsonResponse(response, error.status || 502, { error: error.message });
        }
        const now = new Date().toISOString();
        await saveSettingValue(companyId, `${serviceContractPrefix}${contractId}`, {
            ...contract,
            status: contract.status === 'Borrador' ? 'Enviado' : contract.status,
            sentAt: now,
            sentTo: recipient,
            updatedAt: now
        });
        return jsonResponse(response, 200, { sent: true, to: recipient, url: shareUrl });
    }
    const platformContractInvoiceRoute = path.match(/^\/api\/platform\/contracts\/([^/]+)\/invoices$/);
    if (method === 'POST' && platformContractInvoiceRoute) {
        requirePlatformAdmin(session);
        const contractId = decodeURIComponent(platformContractInvoiceRoute[1]);
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId : '';
        const contract = companyId ? await getSettingValue(companyId, `${serviceContractPrefix}${contractId}`) : null;
        if (!contract) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        const period = typeof body.period === 'string' && /^\d{4}-\d{2}$/.test(body.period)
            ? body.period
            : new Date().toISOString().slice(0, 7);
        const amount = Math.round(Number(body.amount ?? contract.amount) * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
            return jsonResponse(response, 400, { error: 'El monto de la factura no es válido.' });
        }
        const dueDate = typeof body.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.dueDate)
            ? body.dueDate
            : (() => { const date = new Date(); date.setMonth(date.getMonth() + 2); return date.toISOString().slice(0, 10); })();
        const id = randomBytes(10).toString('hex');
        const now = new Date().toISOString();
        const value = {
            contractId,
            companyId,
            companyName: contract.companyName,
            invoiceNumber: `SRV-${period.replace('-', '')}-${String(Date.now()).slice(-5)}`,
            period,
            amount,
            currency: contract.currency || 'USD',
            issueDate: getCurrentPanamaDate(),
            dueDate,
            status: 'Pendiente',
            paidAt: '',
            notes: '',
            createdAt: now,
            updatedAt: now,
            createdBy: session.email
        };
        await saveSettingValue(companyId, `${serviceInvoicePrefix}${id}`, value);
        return jsonResponse(response, 201, { invoice: { ...value, id } });
    }
    const platformInvoiceRoute = path.match(/^\/api\/platform\/contract-invoices\/([^/]+)$/);
    if (method === 'PATCH' && platformInvoiceRoute) {
        requirePlatformAdmin(session);
        const invoiceId = decodeURIComponent(platformInvoiceRoute[1]);
        if (!/^[a-f0-9]{20}$/.test(invoiceId)) return jsonResponse(response, 400, { error: 'Factura no válida.' });
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId : '';
        const status = SERVICE_INVOICE_STATUSES.includes(body.status) ? body.status : '';
        if (!companyId || !status) return jsonResponse(response, 400, { error: 'Indica la empresa y el estado de la factura.' });
        const key = `${serviceInvoicePrefix}${invoiceId}`;
        const current = await getSettingValue(companyId, key);
        if (!current) return jsonResponse(response, 404, { error: 'No se encontró la factura.' });
        const value = {
            ...current,
            status,
            paidAt: status === 'Pagada' ? (current.paidAt || getCurrentPanamaDate()) : '',
            updatedAt: new Date().toISOString()
        };
        await saveSettingValue(companyId, key, value);
        return jsonResponse(response, 200, { invoice: { ...value, id: invoiceId, companyId } });
    }
    const platformInvoiceReceiptRoute = path.match(/^\/api\/platform\/contract-invoices\/([^/]+)\/receipt$/);
    if (method === 'GET' && platformInvoiceReceiptRoute) {
        requirePlatformAdmin(session);
        const invoiceId = decodeURIComponent(platformInvoiceReceiptRoute[1]);
        if (!/^[a-f0-9]{20}$/.test(invoiceId)) return jsonResponse(response, 400, { error: 'Factura no válida.' });
        const companyId = url.searchParams.get('companyId') || '';
        if (!companyId) return jsonResponse(response, 400, { error: 'Indica la empresa de la factura.' });
        const receipt = await getSettingValue(companyId, `contract-invoice-receipt-file:${invoiceId}`);
        if (!receipt) return jsonResponse(response, 404, { error: 'Esta factura no tiene comprobante.' });
        return jsonResponse(response, 200, receipt);
    }
    const platformTokenRoute = path.match(/^\/api\/platform\/companies\/([^/]+)\/payment-token$/);
    if (method === 'POST' && platformTokenRoute) {
        requirePlatformAdmin(session);
        const companyId = decodeURIComponent(platformTokenRoute[1]);
        const companyRows = await supabaseRequest(
            'facturapro_companies',
            `select=id&id=eq.${encodeURIComponent(companyId)}&limit=1`
        );
        if (!companyRows.length) return jsonResponse(response, 404, { error: 'No se encontró la empresa.' });
        const token = randomBytes(24).toString('base64url');
        const tokenHash = createHash('sha256').update(token).digest('hex');
        await companyRequest({ companyId, system: true }, 'facturapro_settings', 'on_conflict=empresa_id,key', {
            method: 'POST',
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: {
                key: paymentIntegrationKey,
                value: { tokenHash, updatedAt: new Date().toISOString(), updatedBy: session.email }
            }
        });
        return jsonResponse(response, 201, { token });
    }
    const platformPaymentReceiptRoute = path.match(/^\/api\/platform\/payments\/([^/]+)\/receipt$/);
    if (method === 'GET' && platformPaymentReceiptRoute) {
        requirePlatformAdmin(session);
        const reportId = decodeURIComponent(platformPaymentReceiptRoute[1]);
        if (!/^[a-f0-9]{24}$/.test(reportId)) return jsonResponse(response, 400, { error: 'Pago no válido.' });
        const companyId = url.searchParams.get('companyId') || '';
        if (!companyId) return jsonResponse(response, 400, { error: 'Indica la empresa del pago.' });
        const file = await getSettingValue(companyId, `payment-report-file:${reportId}`);
        if (!file) return jsonResponse(response, 404, { error: 'Este pago no tiene el archivo adjunto.' });
        return jsonResponse(response, 200, file);
    }
    const platformReviewRoute = path.match(/^\/api\/platform\/payments\/([^/]+)\/review$/);
    if (method === 'POST' && platformReviewRoute) {
        requirePlatformAdmin(session);
        const reportId = decodeURIComponent(platformReviewRoute[1]);
        if (!/^[a-f0-9]{24}$/.test(reportId)) return jsonResponse(response, 400, { error: 'Pago no válido.' });
        const body = await readJson(request);
        const companyId = typeof body.companyId === 'string' ? body.companyId : '';
        const status = body.status === 'Aprobado' || body.status === 'Rechazado' ? body.status : '';
        const reviewNote = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : '';
        if (!companyId || !status) {
            return jsonResponse(response, 400, { error: 'Indica la empresa y el estado del pago.' });
        }
        const reportKey = `${paymentReportPrefix}${reportId}`;
        const rows = await supabaseRequest(
            'facturapro_settings',
            `select=key,value&empresa_id=eq.${encodeURIComponent(companyId)}&key=eq.${encodeURIComponent(reportKey)}&limit=1`
        );
        if (!rows.length) return jsonResponse(response, 404, { error: 'No se encontró el pago.' });
        const value = {
            ...(rows[0].value && typeof rows[0].value === 'object' ? rows[0].value : {}),
            status,
            reviewNote,
            reviewedAt: new Date().toISOString(),
            reviewedBy: session.email
        };
        await companyRequest({ companyId, system: true }, 'facturapro_settings', 'on_conflict=empresa_id,key', {
            method: 'POST',
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: { key: reportKey, value }
        });
        return jsonResponse(response, 200, { payment: { ...normalizePaymentReport(reportId, companyId, '', value) } });
    }
    if (method === 'GET' && path === '/api/bootstrap') {
        const [issuer, invoices, contracts] = await Promise.all([
            getIssuer(session),
            listInvoices(session),
            listContracts(session)
        ]);
        const normalizedInvoices = await normalizeContractInvoiceNumbers(session, invoices, contracts);
        const invoicesWithReminders = await getInvoiceReminderHistory(session, normalizedInvoices);
        return jsonResponse(response, 200, {
            issuer,
            invoices: invoicesWithReminders,
            resendConfigured,
            company: { id: session.companyId, plan: session.plan, role: session.role },
            platformAdmin: isPlatformAdmin(session)
        });
    }
    if (method === 'GET' && path === '/api/subscription') {
        const rows = await companyRequest(
            session,
            'facturapro_settings',
            `select=value&key=eq.subscription-state&limit=1`
        );
        return jsonResponse(response, 200, { state: rows[0]?.value || null });
    }
    if (method === 'PUT' && path === '/api/subscription') {
        const body = await readJson(request);
        const state = body?.state;
        if (!state || typeof state !== 'object' || Array.isArray(state)) {
            return jsonResponse(response, 400, { error: 'El estado de la suscripción no es válido.' });
        }
        if (JSON.stringify(state).length > 100000) {
            return jsonResponse(response, 400, { error: 'El estado de la suscripción es demasiado grande.' });
        }
        await companyRequest(session, 'facturapro_settings', 'on_conflict=empresa_id,key', {
            method: 'POST',
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: { key: 'subscription-state', value: state }
        });
        return jsonResponse(response, 200, { saved: true });
    }

    if (method === 'GET' && path === '/api/clients') {
        return jsonResponse(response, 200, { clients: await getClients(session) });
    }
    if (method === 'PUT' && path === '/api/clients') {
        const body = await readJson(request);
        const client = validateClients([body.client])[0];
        await updateClient(session, client);
        return jsonResponse(response, 200, { client });
    }
    const clientRoute = path.match(/^\/api\/clients\/([^/]+)$/);
    if (clientRoute && method === 'DELETE') {
        const id = decodeURIComponent(clientRoute[1]);
        if (!await removeClient(session, id)) return jsonResponse(response, 404, { error: 'No se encontró el cliente.' });
        return jsonResponse(response, 200, { deleted: true });
    }
    if (method === 'GET' && path === '/api/payables') {
        const rows = await companyRequest(session, 'facturapro_settings', 'select=value&key=eq.payables&limit=1');
        return jsonResponse(response, 200, { payables: Array.isArray(rows[0]?.value) ? rows[0].value : [] });
    }
    if (method === 'PUT' && path === '/api/payables') {
        const body = await readJson(request);
        const payables = validatePayables(body.payables);
        await companyRequest(session, 'facturapro_settings', 'on_conflict=empresa_id,key', {
            method: 'POST',
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: { key: 'payables', value: payables }
        });
        return jsonResponse(response, 200, { payables });
    }
    if (method === 'GET' && path === '/api/providers') {
        const rows = await companyRequest(session, 'facturapro_settings', 'select=value&key=eq.providers&limit=1');
        return jsonResponse(response, 200, { providers: Array.isArray(rows[0]?.value) ? rows[0].value : [] });
    }
    if (method === 'PUT' && path === '/api/providers') {
        const body = await readJson(request);
        const providers = validateProviders(body.providers);
        await companyRequest(session, 'facturapro_settings', 'on_conflict=empresa_id,key', {
            method: 'POST',
            prefer: 'resolution=merge-duplicates,return=minimal',
            body: { key: 'providers', value: providers }
        });
        return jsonResponse(response, 200, { providers });
    }
    if (method === 'GET' && path === '/api/contracts') {
        return jsonResponse(response, 200, { contracts: await listContracts(session) });
    }
    if (method === 'PUT' && path === '/api/contracts') {
        const input = await readJson(request);
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            return jsonResponse(response, 400, { error: 'Los datos del contrato no son válidos.' });
        }
        const existing = input.id ? await getContract(session, validateContractId(input.id)) : null;
        if (input.id && !existing) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        const clientId = validateClientId(input.clientId);
        const clients = await getClients(session);
        const client = clients.find(item => item.id === clientId) || null;
        const contract = validateContract(input, client, existing);
        await saveContract(session, contract);
        return jsonResponse(response, existing ? 200 : 201, {
            contract: await getContractDetails(session, contract)
        });
    }
    const contractInvoiceRoute = path.match(/^\/api\/contracts\/([^/]+)\/invoices$/);
    if (method === 'POST' && contractInvoiceRoute) {
        const id = validateContractId(decodeURIComponent(contractInvoiceRoute[1]));
        const savedContract = await getContract(session, id);
        if (!savedContract) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        const contract = { ...savedContract, id };
        if (!contract.collectionStartedAt) {
            return jsonResponse(response, 409, { error: 'Primero debes empezar a cobrar este contrato.' });
        }

        const charges = await getContractCharges(session, id);
        const dueDate = getNextChargeDueDate(contract, charges);
        if (!dueDate) {
            return jsonResponse(response, 409, { error: 'El contrato no tiene otro período de cobro vigente.' });
        }
        const charge = charges.find(item => item.dueDate === dueDate) || {
            dueDate,
            amount: contract.defaultChargeAmount,
            paidAt: ''
        };
        const identity = getAutomaticInvoiceIdentity(id, dueDate);
        let invoice = await getInvoice(session, identity.id);
        let created = false;
        if (!invoice) {
            const clients = await getClients(session);
            const catalogClient = clients.find(client => client.id === contract.clientId);
            invoice = await createContractInvoice(
                contract,
                charge,
                getCurrentPanamaDate(),
                catalogClient,
                session
            );
            await saveInvoice(session, invoice);
            created = true;
        } else if (invoice.automaticContract?.contractId !== id ||
            invoice.automaticContract?.dueDate !== dueDate ||
            !invoice.automaticContract.email) {
            return jsonResponse(response, 409, { error: 'La factura del período existe con un origen incompatible.' });
        }

        if (invoice.automaticContract.email.status === 'sent') {
            return jsonResponse(response, 200, { invoice, created, emailed: false, alreadySent: true });
        }
        invoice = await ensureContractInvoiceNumber(session, invoice, contract);
        try {
            const sentInvoice = await sendInvoiceWithStatus(invoice, await getIssuer(session), session);
            return jsonResponse(response, 200, { invoice: sentInvoice, created, emailed: true });
        } catch (error) {
            const failedInvoice = await getInvoice(session, invoice.id);
            return jsonResponse(response, error.status || 502, {
                error: error.message,
                invoice: failedInvoice,
                created
            });
        }
    }
    const startCollectionRoute = path.match(/^\/api\/contracts\/([^/]+)\/collection\/start$/);
    if (startCollectionRoute && method === 'POST') {
        const id = validateContractId(decodeURIComponent(startCollectionRoute[1]));
        const contract = await getContract(session, id);
        if (!contract) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        if (contract.collectionStartedAt) {
            return jsonResponse(response, 409, { error: 'El cobro de este contrato ya está iniciado.' });
        }
        const today = getCurrentPanamaDate();
        const startDate = getContractStartDate(contract);
        const endDate = getContractEndDate(contract);
        if (startDate > today) {
            return jsonResponse(response, 400, { error: 'La fecha de inicio del contrato todavía no ha llegado.' });
        }
        if (endDate && today > endDate) {
            return jsonResponse(response, 400, { error: 'La vigencia del contrato ya finalizó.' });
        }
        const updatedContract = {
            ...contract,
            id,
            startDate,
            endDate,
            billingIntervalDays: contract.billingIntervalDays || 30,
            collectionStartedAt: today,
            updatedAt: new Date().toISOString()
        };
        await saveContract(session, updatedContract);
        return jsonResponse(response, 200, { contract: await getContractDetails(session, updatedContract) });
    }
    const chargePaymentRoute = path.match(/^\/api\/contracts\/([^/]+)\/charges\/([^/]+)\/payment$/);
    if (chargePaymentRoute && ['PUT', 'DELETE'].includes(method)) {
        const id = validateContractId(decodeURIComponent(chargePaymentRoute[1]));
        const dueDate = decodeURIComponent(chargePaymentRoute[2]);
        if (!isValidContractPaymentDate(dueDate)) {
            return jsonResponse(response, 400, { error: 'La fecha del cobro no es válida.' });
        }
        const contract = await getContract(session, id);
        if (!contract) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        const activationDate = getContractActivationDate(contract);
        if (!activationDate) {
            return jsonResponse(response, 400, { error: 'Primero debes empezar a cobrar este contrato.' });
        }
        const charges = await getContractCharges(session, id);
        const nextChargeDate = getNextChargeDueDate(contract, charges);
        const existingCharge = charges.find(charge => charge.dueDate === dueDate);
        if (method === 'PUT') {
            if (dueDate !== nextChargeDate) {
                return jsonResponse(response, 409, { error: 'Este ya no es el período de cobro pendiente.' });
            }
            const body = await readJson(request);
            const paidAt = validateContractPaymentDate(body?.paidAt);
            const today = getCurrentPanamaDate();
            if (paidAt < activationDate || paidAt > today) {
                return jsonResponse(response, 400, { error: 'La fecha de pago debe estar entre el inicio del cobro y hoy.' });
            }
            if (existingCharge?.paidAt) {
                return jsonResponse(response, 409, { error: 'Este cobro ya está pagado.' });
            }
            const amount = existingCharge?.amount ??
                Number(contract.defaultChargeAmount ?? contract.monthlyAmount);
            if (!Number.isFinite(amount) || amount <= 0) {
                return jsonResponse(response, 409, { error: 'Primero define el monto de este cobro.' });
            }
            await saveContractCharge(session, id, dueDate, amount, paidAt);
            return jsonResponse(response, 200, {
                charge: { dueDate, amount, paidAt },
                contract: await getContractDetails(session, { ...contract, id })
            });
        }
        if (!existingCharge) {
            return jsonResponse(response, 409, { error: 'No se encontró el período de cobro.' });
        }
        const latestPaidCharge = charges
            .filter(charge => charge.paidAt)
            .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
            .at(-1);
        if (!existingCharge.paidAt || latestPaidCharge?.dueDate !== dueDate) {
            return jsonResponse(response, 409, { error: 'Solo se puede revertir el pago más reciente.' });
        }
        await saveContractCharge(session, id, dueDate, existingCharge.amount);
        return jsonResponse(response, 200, {
            charge: { dueDate, amount: existingCharge.amount, paidAt: '' },
            contract: await getContractDetails(session, { ...contract, id })
        });
    }
    const contractChargeRoute = path.match(/^\/api\/contracts\/([^/]+)\/charges\/([^/]+)$/);
    if (contractChargeRoute && method === 'PUT') {
        const id = validateContractId(decodeURIComponent(contractChargeRoute[1]));
        const dueDate = decodeURIComponent(contractChargeRoute[2]);
        if (!isValidContractPaymentDate(dueDate)) {
            return jsonResponse(response, 400, { error: 'La fecha del cobro no es válida.' });
        }
        const contract = await getContract(session, id);
        if (!contract) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        if (!contract.collectionStartedAt) {
            return jsonResponse(response, 400, { error: 'Primero debes empezar a cobrar este contrato.' });
        }
        const charges = await getContractCharges(session, id);
        if (getNextChargeDueDate(contract, charges) !== dueDate) {
            return jsonResponse(response, 409, { error: 'Este ya no es el período de cobro pendiente.' });
        }
        const existingCharge = charges.find(charge => charge.dueDate === dueDate);
        if (existingCharge?.paidAt) {
            return jsonResponse(response, 409, { error: 'No se puede cambiar el monto de un cobro pagado.' });
        }
        const body = await readJson(request);
        const rawAmount = body?.amount;
        const amount = typeof rawAmount === 'number' ||
            (typeof rawAmount === 'string' && rawAmount.trim() !== '')
            ? Number(rawAmount)
            : Number.NaN;
        const roundedAmount = Math.round(amount * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000 ||
            Math.abs(amount - roundedAmount) > 1e-8) {
            return jsonResponse(response, 400, { error: 'El monto del cobro debe ser mayor que cero y tener hasta dos decimales.' });
        }
        await saveContractCharge(session, id, dueDate, roundedAmount);
        return jsonResponse(response, 200, {
            charge: { dueDate, amount: roundedAmount, paidAt: '' },
            contract: await getContractDetails(session, { ...contract, id })
        });
    }
    const contractRoute = path.match(/^\/api\/contracts\/([^/]+)$/);
    if (contractRoute && method === 'DELETE') {
        const id = decodeURIComponent(contractRoute[1]);
        if (!await getContract(session, id)) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        if (!await deleteContract(session, id)) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        return jsonResponse(response, 200, { deleted: true });
    }
    const contractShareRoute = path.match(/^\/api\/contracts\/([^/]+)\/share$/);
    if (method === 'POST' && contractShareRoute) {
        const id = validateContractId(decodeURIComponent(contractShareRoute[1]));
        if (!await getContract(session, id)) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        const token = await createContractShareToken(session, id);
        return jsonResponse(response, 200, { token, url: contractPortalUrl(request, token) });
    }
    const contractEmailRoute = path.match(/^\/api\/contracts\/([^/]+)\/email$/);
    if (method === 'POST' && contractEmailRoute) {
        const id = validateContractId(decodeURIComponent(contractEmailRoute[1]));
        const contract = await getContract(session, id);
        if (!contract) return jsonResponse(response, 404, { error: 'No se encontró el contrato.' });
        const clients = await getClients(session);
        const client = clients.find(item => item.id === contract.clientId) || null;
        const recipient = (client?.email || contract.clientEmail || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
            return jsonResponse(response, 400, { error: 'El cliente no tiene un correo electrónico válido.' });
        }
        const token = await createContractShareToken(session, id);
        const shareUrl = contractPortalUrl(request, token);
        const [issuer, invoices, charges] = await Promise.all([
            getIssuer(session),
            listInvoices(session),
            getContractCharges(session, id)
        ]);
        const contractInvoices = invoices.filter(invoice => invoice.automaticContract?.contractId === id);
        try {
            await sendContractEmail({
                contract: { ...contract, id, nextChargeDate: getNextChargeDueDate(contract, charges) },
                recipient,
                invoices: contractInvoices,
                issuer,
                shareUrl
            });
        } catch (error) {
            return jsonResponse(response, error.status || 502, { error: error.message });
        }
        return jsonResponse(response, 200, { sent: true, to: recipient, url: shareUrl });
    }
    const invoiceEmailRetryRoute = path.match(/^\/api\/invoices\/([^/]+)\/email\/retry$/);
    if (method === 'POST' && invoiceEmailRetryRoute) {
        const id = decodeURIComponent(invoiceEmailRetryRoute[1]);
        const invoice = await getInvoice(session, id);
        if (!invoice) return jsonResponse(response, 404, { error: 'No se encontró la factura.' });
        if (!invoice.automaticContract?.email) {
            return jsonResponse(response, 409, { error: 'Esta factura no tiene un envío automático pendiente.' });
        }
        if (invoice.automaticContract.email.status === 'sent') {
            return jsonResponse(response, 409, { error: 'La factura ya fue enviada por correo.' });
        }
        try {
            const contract = await getContract(session, invoice.automaticContract.contractId);
            const numberedInvoice = await ensureContractInvoiceNumber(session, invoice, contract);
            const updatedInvoice = await sendInvoiceWithStatus(
                numberedInvoice,
                await getIssuer(session),
                session
            );
            return jsonResponse(response, 200, { invoice: updatedInvoice });
        } catch (error) {
            return jsonResponse(response, error.status || 502, {
                error: error.message,
                invoice: await getInvoice(session, invoice.id)
            });
        }
    }
    if (method === 'PUT' && path === '/api/settings/issuer') {
        if (!['owner', 'admin'].includes(session.role)) {
            return jsonResponse(response, 403, { error: 'Solo el propietario o un administrador puede editar los datos de pago de la empresa.' });
        }
        const issuer = validateIssuer(await readJson(request));
        await saveIssuer(session, issuer);
        return jsonResponse(response, 200, { issuer });
    }
    if (method === 'POST' && path === '/api/migrate') {
        if ((await listInvoices(session)).length > 0) {
            return jsonResponse(response, 409, { error: 'La base de datos ya contiene facturas; no se importaron datos.' });
        }
        const body = await readJson(request);
        if (!Array.isArray(body.invoices) || body.invoices.length > 5000) {
            return jsonResponse(response, 400, { error: 'La lista de facturas para importar no es válida.' });
        }
        const invoices = body.invoices.map(validateInvoice);
        if (body.issuer) await saveIssuer(session, validateIssuer(body.issuer));
        await saveInvoices(session, invoices);
        const [issuer, savedInvoices] = await Promise.all([getIssuer(session), listInvoices(session)]);
        return jsonResponse(response, 200, { issuer, invoices: savedInvoices });
    }
    if (method === 'GET' && path === '/api/invoices') {
        const [invoices, contracts] = await Promise.all([listInvoices(session), listContracts(session)]);
        return jsonResponse(response, 200, {
            invoices: await getInvoiceReminderHistory(
                session,
                await normalizeContractInvoiceNumbers(session, invoices, contracts)
            )
        });
    }
    if (method === 'POST' && path === '/api/invoices') {
        const invoiceInput = await readJson(request);
        const validatedInvoice = validateInvoice(invoiceInput);
        if (validatedInvoice.status === 'Anulada' && !validatedInvoice.voidReason) {
            return jsonResponse(response, 400, { error: 'Indica el motivo de anulación.' });
        }
        if (validatedInvoice.status === 'Pagada' && !validatedInvoice.paidAt) {
            validatedInvoice.paidAt = getCurrentPanamaDate();
        }
        const invoice = addInvoiceAuditEntry(validatedInvoice, {
            action: validatedInvoice.status === 'Anulada' ? 'voided' : 'created',
            actor: session.email,
            reason: validatedInvoice.voidReason,
            changedFields: ['invoice']
        });
        await saveInvoice(session, invoice);
        return jsonResponse(response, 201, { invoice });
    }
    const invoiceRoute = path.match(/^\/api\/invoices\/([^/]+)(?:\/status)?$/);
    if (invoiceRoute) {
        const id = decodeURIComponent(invoiceRoute[1]);
        const existing = await getInvoice(session, id);
        if (!existing) return jsonResponse(response, 404, { error: 'No se encontró la factura.' });
        if (method === 'DELETE' && !path.endsWith('/status')) {
            if (!await deleteInvoice(session, id)) return jsonResponse(response, 404, { error: 'No se encontró la factura.' });
            return jsonResponse(response, 200, { deleted: true });
        }
        if (method === 'PUT' && !path.endsWith('/status')) {
            const input = await readJson(request);
            const validatedInvoice = validateInvoice({ ...input, id });
            if (validatedInvoice.status === 'Anulada' && existing.status !== 'Anulada' &&
                !validatedInvoice.voidReason) {
                return jsonResponse(response, 400, { error: 'Indica el motivo de anulación.' });
            }
            if (validatedInvoice.status === 'Anulada' && !validatedInvoice.voidReason) {
                validatedInvoice.voidReason = existing.voidReason || '';
            }
            validatedInvoice.paidAt = validatedInvoice.status === 'Pagada'
                ? validatedInvoice.paidAt || existing.paidAt || getCurrentPanamaDate()
                : '';
            const invoice = existing.automaticContract
                ? { ...validatedInvoice, automaticContract: existing.automaticContract }
                : validatedInvoice;
            const auditedInvoice = auditInvoiceChange(
                existing,
                invoice,
                session,
                validatedInvoice.status === 'Anulada' ? validatedInvoice.voidReason : ''
            );
            await saveInvoice(session, auditedInvoice);
            return jsonResponse(response, 200, { invoice: auditedInvoice });
        }
        if (method === 'PATCH' && path.endsWith('/status')) {
            const body = await readJson(request);
            if (!['Pendiente', 'Pagada', 'Anulada'].includes(body.status)) {
                return jsonResponse(response, 400, { error: 'El estado de la factura no es válido.' });
            }
            const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
            if (reason.length > 500) {
                return jsonResponse(response, 400, { error: 'El motivo de anulación debe tener hasta 500 caracteres.' });
            }
            if (body.status === 'Anulada' && existing.status !== 'Anulada' && !reason) {
                return jsonResponse(response, 400, { error: 'Indica el motivo de anulación.' });
            }
            const updatedInvoice = {
                ...existing,
                status: body.status,
                voidReason: body.status === 'Anulada' ? reason || existing.voidReason || '' : existing.voidReason || '',
                paidAt: body.status === 'Pagada'
                    ? existing.paidAt || getCurrentPanamaDate()
                    : '',
                updatedAt: new Date().toISOString()
            };
            const invoice = auditInvoiceChange(existing, updatedInvoice, session, reason);
            await saveInvoice(session, invoice);
            return jsonResponse(response, 200, { invoice });
        }
    }
    const invoiceEmailRoute = path.match(/^\/api\/invoices\/([^/]+)\/email$/);
    if (method === 'POST' && invoiceEmailRoute) {
        const id = decodeURIComponent(invoiceEmailRoute[1]);
        const existing = await getInvoice(session, id);
        if (!existing) return jsonResponse(response, 404, { error: 'No se encontró la factura.' });
        if (existing.status === 'Anulada') {
            return jsonResponse(response, 409, { error: 'No se puede enviar una factura anulada.' });
        }
        const recipient = existing.client?.email || '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
            return jsonResponse(response, 400, { error: 'El cliente no tiene un correo electrónico válido.' });
        }
        try {
            await sendInvoiceEmail(existing, await getIssuer(session));
        } catch (error) {
            return jsonResponse(response, error.status || 502, { error: error.message });
        }
        if (existing.automaticContract) {
            const now = new Date().toISOString();
            const updated = {
                ...existing,
                automaticContract: {
                    ...existing.automaticContract,
                    email: { ...existing.automaticContract.email, status: 'sent', sentAt: now, lastAttemptAt: now }
                }
            };
            await saveInvoice(session, auditInvoiceChange(existing, updated, session, 'Reenvío manual al cliente'));
        }
        return jsonResponse(response, 200, { sent: true, to: recipient });
    }
    return jsonResponse(response, 404, { error: 'Ruta no encontrada.' });
}

export async function handleRequest(request, response) {
    try {
        const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
        if (url.pathname.startsWith('/api/')) {
            await handleApi(request, response, url);
            return;
        }
        if ((request.method === 'GET' || request.method === 'HEAD') && publicHtmlPaths.has(url.pathname)) {
            const html = readFileSync(publicHtmlPaths.get(url.pathname));
            response.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-cache',
                'X-Content-Type-Options': 'nosniff',
                'Referrer-Policy': 'same-origin'
            });
            response.end(request.method === 'HEAD' ? undefined : html);
            return;
        }
        if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/tailwind.css') {
            const css = readFileSync(cssPath);
            response.writeHead(200, {
                'Content-Type': 'text/css; charset=utf-8',
                'Cache-Control': 'no-cache',
                'X-Content-Type-Options': 'nosniff'
            });
            response.end(request.method === 'HEAD' ? undefined : css);
            return;
        }
        jsonResponse(response, 404, { error: 'Recurso no encontrado.' });
    } catch (error) {
        if (response.headersSent) {
            response.destroy(error);
            return;
        }
        console.error(error);
        jsonResponse(response, error.status || 500, {
            error: error.status ? error.message : 'Error interno del servidor.'
        });
    }
}

function millisecondsUntilPanamaMidnight() {
    const tomorrow = addContractDays(getCurrentPanamaDate(), 1);
    return Math.max(1000, Date.parse(`${tomorrow}T05:00:00.000Z`) - Date.now());
}

function scheduleLocalContractAutomation() {
    if (process.env.VERCEL === '1') return;
    contractAutomationTimer = setTimeout(async () => {
        try {
            const result = await processContractInvoiceAutomation();
            if (result.failed.length) {
                console.error('Scheduled contract invoice processing completed with failures:', result.failed);
            } else if (result.created || result.emailed || result.reminders.sent) {
                console.log(
                    `Scheduled invoices: ${result.created} created, ${result.emailed} emailed, ` +
                    `${result.reminders.sent} reminders sent.`
                );
            }
        } catch (error) {
            console.error('Scheduled contract invoice processing failed:', error);
        } finally {
            scheduleLocalContractAutomation();
        }
    }, millisecondsUntilPanamaMidnight());
}

function scheduleLocalBackup() {
    if (process.env.VERCEL === '1') return;
    const backupConfigured = process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID &&
        process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET_NAME && process.env.BACKUP_ENCRYPTION_KEY;
    if (!backupConfigured) return;
    backupTimer = setTimeout(async () => {
        try {
            const backup = await createDailyBackup();
            console.log(`Scheduled R2 backup created: ${backup.key} (${backup.bytes} bytes).`);
        } catch (error) {
            console.error('Scheduled R2 backup failed:', error);
        } finally {
            scheduleLocalBackup();
        }
    }, millisecondsUntilPanamaMidnight());
}

let server;
async function startServer() {
    if (!supabaseAnonKey) {
        throw new Error('Configura SUPABASE_ANON_KEY para autenticar usuarios y aplicar aislamiento RLS por empresa.');
    }
    await supabaseRequest('facturapro_admin', 'select=id&limit=1');
    await supabaseRequest('facturapro_companies', 'select=id&limit=1');
    await supabaseRequest('facturapro_memberships', 'select=user_id&limit=1');
    await supabaseRequest('facturapro_sessions', 'select=token_hash&limit=1');
    await supabaseRequest('rpc/facturapro_login_is_blocked', '', {
        method: 'POST',
        body: { p_attempt_key: '0'.repeat(64) }
    });
    const companies = await supabaseRequest('facturapro_companies', 'select=id&limit=1');
    if (!companies.length) {
        if (!configuredSetupToken) {
            throw new Error('Configura FACTURAPRO_SETUP_TOKEN en .env (mínimo 32 caracteres) antes de crear la empresa propietaria.');
        }
        setupTokenExpiresAt = Date.now() + 15 * 60 * 1000;
    }
    server = createServer(handleRequest);
    server.listen(port, host, () => {
        console.log(`FacturaPro listo en http://${host}:${port}`);
        console.log('Base de datos: Supabase Postgres');
        if (process.env.VERCEL !== '1') {
            processContractInvoiceAutomation().then(result => {
                if (result.failed.length) {
                    console.error('Startup contract invoice processing completed with failures:', result.failed);
                } else if (result.created || result.emailed) {
                    console.log(`Startup contract invoices: ${result.created} created, ${result.emailed} emailed.`);
                }
            }).catch(error => console.error('Startup contract invoice processing failed:', error));
            scheduleLocalContractAutomation();
            scheduleLocalBackup();
        }
    });
}

function closeServer() {
    if (contractAutomationTimer) clearTimeout(contractAutomationTimer);
    if (backupTimer) clearTimeout(backupTimer);
    if (!server) return process.exit(0);
    server.close(() => {
        process.exit(0);
    });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
    process.on('SIGINT', closeServer);
    process.on('SIGTERM', closeServer);
    startServer().catch(error => {
        console.error(`No se pudo iniciar FacturaPro: ${error.message}`);
        process.exitCode = 1;
    });
}
