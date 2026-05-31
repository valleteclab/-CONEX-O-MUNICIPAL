// Smoke test end-to-end — emissão de NFS-e na Spedy (sandbox).
//
// Requer rede liberada para o host da Spedy e a chave owner em variável de ambiente:
//   SPEDY_OWNER_API_KEY=<sua-chave> node tools/smoke-spedy-nfse.mjs
//
// Opcional:
//   SPEDY_BASE_URL (default: https://sandbox-api.spedy.com.br/v1)
//   SPEDY_COMPANY_API_KEY  -> pula o registro e emite direto com a chave da empresa
//
// Os payloads abaixo espelham apps/api/src/erp/services/spedy.service.ts.

const BASE = process.env.SPEDY_BASE_URL || 'https://sandbox-api.spedy.com.br/v1';
const OWNER_KEY = process.env.SPEDY_OWNER_API_KEY || '';
let companyKey = process.env.SPEDY_COMPANY_API_KEY || '';

if (!OWNER_KEY && !companyKey) {
  console.error('Defina SPEDY_OWNER_API_KEY (para registrar empresa) ou SPEDY_COMPANY_API_KEY (para emitir direto).');
  process.exit(1);
}

async function req(method, path, body, key) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': key },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, ok: res.ok, json };
}

const integrationId = `smoke-${Date.now()}`.slice(0, 36);

async function ensureCompany() {
  if (companyKey) {
    console.log('Usando SPEDY_COMPANY_API_KEY (registro pulado).\n');
    return;
  }
  console.log('=> POST /companies (registro do emitente)');
  const payload = {
    name: 'Empresa Demo Conexao',
    legalName: 'Empresa Demo Conexao LTDA',
    federalTaxNumber: '08187168000160',
    email: 'fiscal@example.com',
    address: {
      street: 'Av Teste',
      number: '100',
      district: 'Centro',
      postalCode: '88010000',
      city: { code: '4205407' }, // Florianópolis
    },
    taxRegime: 'simplesNacional',
    economicActivities: [{ code: '6201500', isMain: true }],
  };
  const r = await req('POST', '/companies', payload, OWNER_KEY);
  console.log(`   HTTP ${r.status}`, JSON.stringify(r.json));
  if (!r.ok || !r.json?.id) {
    throw new Error('Falha ao registrar empresa (veja resposta acima).');
  }
  companyKey = r.json.apiCredentials?.apiKey;
  console.log(`   companyId=${r.json.id}  apiKey=${companyKey ? 'OK' : 'AUSENTE'}\n`);
  if (!companyKey) throw new Error('Spedy não retornou apiKey da empresa.');
  console.log('   (lembre: emissão real exige certificado A1 carregado na empresa)\n');
}

async function emitNfse() {
  console.log('=> POST /service-invoices (emissão NFS-e)');
  const total = 100.0;
  const issAliquota = 2;
  const payload = {
    integrationId,
    effectiveDate: new Date().toISOString(),
    status: 'enqueued',
    sendEmailToCustomer: true,
    federalServiceCode: '1.07',
    cityServiceCode: '107',
    taxationType: 'taxationInMunicipality',
    description: 'Servico de suporte tecnico (Qtd: 1)',
    receiver: {
      name: 'Cliente Teste LTDA',
      federalTaxNumber: '11144477735',
      email: 'cliente@example.com',
    },
    total: {
      invoiceAmount: total,
      issRate: issAliquota / 100,
      issAmount: (total * issAliquota) / 100,
      issWithheld: false,
    },
  };
  const r = await req('POST', '/service-invoices', payload, companyKey);
  console.log(`   HTTP ${r.status}`, JSON.stringify(r.json));
  return r.json?.id;
}

async function pollStatus(id) {
  if (!id) return;
  console.log(`\n=> GET /service-invoices/${id} (status)`);
  for (let i = 0; i < 5; i++) {
    await new Promise((res) => setTimeout(res, 3000));
    const r = await req('GET', `/service-invoices/${encodeURIComponent(id)}`, undefined, companyKey);
    console.log(`   [${i + 1}] HTTP ${r.status} status=${r.json?.status} numero=${r.json?.number ?? '-'}`);
    if (['authorized', 'rejected', 'canceled'].includes(r.json?.status)) {
      console.log('  ', JSON.stringify(r.json));
      return;
    }
  }
  console.log('   (ainda processando após as tentativas)');
}

(async () => {
  console.log(`Base: ${BASE}\nidIntegracao: ${integrationId}\n`);
  await ensureCompany();
  const id = await emitNfse();
  await pollStatus(id);
})().catch((err) => {
  console.error('\nERRO:', err.message);
  process.exit(1);
});
