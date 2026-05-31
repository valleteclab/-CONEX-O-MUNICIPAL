#!/usr/bin/env node
// Smoke test de emissão de NFS-e via Spedy.
//
// Espelha apps/api/src/erp/services/spedy.service.ts (auth X-Api-Key,
// POST /service-invoices, status em /service-invoices/:id).
//
// Uso:
//   SPEDY_OWNER_API_KEY=xxxx node tools/smoke-spedy-nfse.mjs
//
// Variáveis de ambiente:
//   SPEDY_OWNER_API_KEY  (obrigatória) chave da conta — emite e lista empresas
//   SPEDY_BASE_URL       (opcional)    default: https://sandbox-api.spedy.com.br/v1
//   SPEDY_COMPANY_KEY    (opcional)    apiKey de uma empresa específica para emitir
//
// Nota: a Spedy mascara o apiKey de uma empresa após o registro (ex.: "df47****"),
// então não é possível recuperá-lo via GET /companies. A própria chave da conta
// (owner) já está associada à empresa emitente e é usada para emitir por padrão.
//
// Por padrão aponta para o SANDBOX da Spedy. Para apontar para produção é
// preciso setar SPEDY_BASE_URL explicitamente.

const BASE_URL = (process.env.SPEDY_BASE_URL ?? 'https://sandbox-api.spedy.com.br/v1').replace(/\/$/, '');
const OWNER_KEY = process.env.SPEDY_OWNER_API_KEY ?? '';

const c = {
  reset: '\x1b[0m', dim: '\x1b[2m', red: '\x1b[31m', green: '\x1b[32m',
  yellow: '\x1b[33m', cyan: '\x1b[36m', bold: '\x1b[1m',
};
const step = (n, msg) => console.log(`\n${c.bold}${c.cyan}[${n}]${c.reset} ${msg}`);
const ok = (msg) => console.log(`    ${c.green}✓${c.reset} ${msg}`);
const warn = (msg) => console.log(`    ${c.yellow}!${c.reset} ${msg}`);
const fail = (msg) => console.log(`    ${c.red}✗${c.reset} ${msg}`);
const detail = (obj) => console.log(c.dim + JSON.stringify(obj, null, 2).split('\n').map((l) => '    ' + l).join('\n') + c.reset);

async function spedy(method, path, { body, apiKey } = {}) {
  const url = `${BASE_URL}${path}`;
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey ?? OWNER_KEY },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text().catch(() => '');
  let parsed;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    if (parsed?.errors?.length) msg = parsed.errors.map((e) => e.message).filter(Boolean).join('; ');
    else if (parsed?.message) msg = parsed.message;
    const err = new Error(msg);
    err.status = res.status;
    err.payload = parsed;
    throw err;
  }
  return parsed;
}

// Resolve a chave de emissão e o emitente associado (para relatório).
async function resolveEmitter() {
  const apiKey = process.env.SPEDY_COMPANY_KEY?.trim() || OWNER_KEY;
  const source = process.env.SPEDY_COMPANY_KEY?.trim() ? 'SPEDY_COMPANY_KEY' : 'owner key';

  // Tenta identificar a empresa emitente apenas para exibição.
  let label = '(não identificada)';
  try {
    const list = await spedy('GET', '/companies?pageSize=1', { apiKey });
    const items = Array.isArray(list) ? list : (list?.data ?? list?.items ?? []);
    const co = items[0];
    if (co) label = `${co.legalName ?? co.name ?? co.id}${co.federalTaxNumber ? ` (CNPJ ${co.federalTaxNumber})` : ''}`;
  } catch { /* informativo apenas */ }

  return { apiKey, source, label };
}

async function main() {
  console.log(`${c.bold}Smoke test NFS-e Spedy${c.reset}`);
  console.log(`${c.dim}Base URL: ${BASE_URL}${c.reset}`);
  if (/sandbox/i.test(BASE_URL)) console.log(`${c.dim}Ambiente: SANDBOX${c.reset}`);
  else console.log(`${c.yellow}${c.bold}Ambiente: PRODUÇÃO — emitirá nota real!${c.reset}`);

  if (!OWNER_KEY.trim()) {
    fail('SPEDY_OWNER_API_KEY não definida.');
    process.exit(1);
  }

  // 1) Conectividade
  step(1, 'Testando conectividade e validade da chave (GET /companies)');
  try {
    await spedy('GET', '/companies?pageSize=1');
    ok('Spedy acessível e chave aceita.');
  } catch (err) {
    fail(`Falha de conectividade: ${err.message}`);
    if (err.payload) detail(err.payload);
    process.exit(1);
  }

  // 2) Empresa emitente
  step(2, 'Resolvendo empresa emitente');
  const company = await resolveEmitter();
  ok(`Emitente: ${company.label}`);
  ok(`Chave de emissão: ${company.source}`);

  // 3) Emissão da NFS-e
  step(3, 'Emitindo NFS-e (POST /service-invoices)');
  const integrationId = `smoke-${Date.now()}`.slice(0, 36);
  const total = 100;
  const issAliquota = 2;
  const invoicePayload = {
    integrationId,
    effectiveDate: new Date().toISOString(),
    status: 'enqueued',
    sendEmailToCustomer: false,
    federalServiceCode: '1.07',
    cityServiceCode: '107',
    taxationType: 'taxationInMunicipality',
    description: 'Servico de teste (smoke test) - sem valor fiscal',
    total: {
      invoiceAmount: total,
      issRate: issAliquota / 100,
      issAmount: (total * issAliquota) / 100,
      issWithheld: false,
    },
  };
  detail(invoicePayload);

  let invoice;
  try {
    invoice = await spedy('POST', '/service-invoices', { body: invoicePayload, apiKey: company.apiKey });
    ok(`NFS-e aceita — id=${invoice?.id} status=${invoice?.status} ambiente=${invoice?.environmentType ?? '?'}`);
  } catch (err) {
    fail(`Emissão recusada: ${err.message}`);
    if (err.payload) detail(err.payload);
    process.exit(1);
  }

  // 4) Status (poll curto)
  if (invoice?.id) {
    step(4, 'Consultando status do processamento');
    let last;
    for (let i = 1; i <= 5; i++) {
      try {
        const st = await spedy('GET', `/service-invoices/${encodeURIComponent(invoice.id)}`, { apiKey: company.apiKey });
        last = st;
        const ps = st?.processingDetail;
        console.log(`    tentativa ${i}: ambiente=${c.bold}${st?.environmentType}${c.reset} status=${c.bold}${st?.status}${c.reset}` +
          (ps?.message ? ` — ${ps.message}` : '') + (ps?.code ? ` [${ps.code}]` : '') + (st?.number ? ` (nº ${st.number})` : ''));
        if (['authorized', 'rejected', 'denied', 'canceled'].includes((st?.status ?? '').toLowerCase())) {
          if (st.status === 'authorized') ok(`Autorizada — nº ${st.number}, chave ${st.accessKey ?? 'n/d'}`);
          else warn(`Status final: ${st.status}`);
          break;
        }
      } catch (err) {
        warn(`Consulta falhou: ${err.message}`);
        break;
      }
      if (i < 5) await new Promise((r) => setTimeout(r, 3000));
    }

    // Dicas sobre o ambiente da conta Spedy (controlado no painel, não pela API).
    const env = last?.environmentType;
    const code = last?.processingDetail?.code;
    if (last?.status === 'authorized' && env === 'simulation') {
      warn('Ambiente = SIMULAÇÃO: a autorização é MOCKADA (não é NFS-e fiscal real).');
      warn('Para emissão de verdade, mude a empresa para Homologação/Produção no painel da Spedy.');
    } else if (env === 'development' && code === 'E0717') {
      warn('Ambiente = HOMOLOGAÇÃO (development): assinatura não aplicada (E0717).');
      warn('Verifique no painel da Spedy se o certificado está habilitado para assinar, ou contate o suporte.');
    }
  }

  console.log(`\n${c.green}${c.bold}Smoke test concluído.${c.reset}`);
}

main().catch((err) => {
  fail(`Erro inesperado: ${err?.message ?? err}`);
  process.exit(1);
});
