import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { ErpBusiness } from '../../entities/erp-business.entity';
import { ErpSalesOrder } from '../../entities/erp-sales-order.entity';
import { SpedyService } from './spedy.service';

/** Cria uma Response fake para o fetch global. */
function fakeResponse(status: number, body: unknown): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  } as unknown as Response;
}

describe('SpedyService', () => {
  let fetchMock: jest.Mock;
  let businesses: { update: jest.Mock };
  let config: { get: jest.Mock };
  let service: SpedyService;

  /** Business registrado na Spedy (com apiKey/companyId no fiscalConfig). */
  function registeredBusiness(overrides: Partial<ErpBusiness> = {}): ErpBusiness {
    return {
      id: 'business-1',
      tradeName: 'Loja Demo',
      legalName: 'Loja Demo LTDA',
      document: '08.187.168/0001-60',
      taxRegime: 'simples_nacional',
      cityIbgeCode: '4205407',
      address: {
        logradouro: 'Av Teste',
        numero: '100',
        bairro: 'Centro',
        cep: '88010-000',
        cidade: 'Florianopolis',
        uf: 'SC',
      },
      fiscalConfig: {
        nfse: { serviceCode: '1.07', cnae: '6201500', issAliquota: 2 },
        spedy: { companyId: 'comp-123', apiKey: 'biz-key-abc', registered: true },
      },
      ...overrides,
    } as unknown as ErpBusiness;
  }

  function order(overrides: Partial<ErpSalesOrder> = {}): ErpSalesOrder {
    return {
      id: 'order-1',
      totalAmount: '100.00',
      party: {
        name: 'Cliente Teste',
        legalName: 'Cliente Teste LTDA',
        document: '111.444.777-35',
        email: 'cliente@example.com',
      },
      items: [
        {
          productId: 'prod-1',
          qty: '2',
          unitPrice: '50.00',
          product: { name: 'Suporte tecnico', sku: 'SUP-1', unit: 'UN' },
        },
      ],
      ...overrides,
    } as unknown as ErpSalesOrder;
  }

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    businesses = { update: jest.fn(async () => undefined) };
    config = {
      get: jest.fn((key: string, fallback?: unknown) => {
        if (key === 'fiscal.spedyBaseUrl') return 'https://sandbox-api.spedy.com.br/v1';
        if (key === 'fiscal.spedyOwnerApiKey') return 'owner-key-xyz';
        return fallback;
      }),
    };
    service = new SpedyService(
      config as unknown as ConfigService,
      businesses as unknown as Repository<ErpBusiness>,
    );
  });

  it('suporta apenas NFS-e e NF-e (nao NFC-e)', () => {
    expect(service.supportsType('nfse')).toBe(true);
    expect(service.supportsType('nfe')).toBe(true);
    expect(service.supportsType('nfce')).toBe(false);
  });

  it('emite NFS-e montando o payload e a chave de API da empresa', async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse(200, {
        id: 'inv-1',
        status: 'authorized',
        number: 42,
        series: '1',
        issuedOn: '2026-05-31T10:00:00Z',
        authorization: { date: '2026-05-31T10:01:00Z' },
      }),
    );

    const result = await service.emitNfse(registeredBusiness(), order(), 'integ-123');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://sandbox-api.spedy.com.br/v1/service-invoices');
    expect(init.method).toBe('POST');
    // usa a chave da empresa, nao a do owner
    expect(init.headers['X-Api-Key']).toBe('biz-key-abc');

    const payload = JSON.parse(init.body);
    expect(payload.federalServiceCode).toBe('1.07');
    expect(payload.cityServiceCode).toBe('107'); // serviceCode sem ponto
    expect(payload.total.invoiceAmount).toBe(100);
    expect(payload.total.issRate).toBe(0.02);
    expect(payload.total.issAmount).toBe(2);
    expect(payload.receiver.federalTaxNumber).toBe('11144477735');

    // resposta normalizada para o dominio interno
    expect(result.providerId).toBe('inv-1');
    expect(result.status).toBe('authorized');
    expect(result.numero).toBe('42');
    expect(result.authorizedAt).toBe('2026-05-31T10:01:00Z');
  });

  it('rejeita emissao de NFS-e quando a empresa nao esta registrada na Spedy', async () => {
    const business = registeredBusiness({ fiscalConfig: { nfse: {} } as any });
    await expect(service.emitNfse(business, order(), 'integ-1')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('emite NF-e com itens, ICMS de Simples (CSOSN 400) e pagamento', async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse(200, { id: 'inv-2', status: 'enqueued', accessKey: '4350'.padEnd(44, '0') }),
    );

    const ord = order({
      items: [
        {
          productId: 'prod-1',
          qty: '3',
          unitPrice: '10.00',
          product: { name: 'Produto X', sku: 'X1', unit: 'UN', ncm: '6109.10.00', cfopDefault: '5102', originCode: '0' },
        },
      ],
    } as any);

    const result = await service.emitNfe(registeredBusiness(), ord, 'integ-9');

    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(fetchMock.mock.calls[0][0]).toContain('/product-invoices');
    expect(payload.items[0].ncm).toBe('61091000'); // normalizado p/ 8 digitos
    expect(payload.items[0].cfop).toBe(5102);
    expect(payload.items[0].taxes.icms).toEqual({ origin: 0, csosn: 400 });
    // pagamento usa order.totalAmount (100), nao a soma dos itens
    expect(payload.payments[0]).toEqual({ method: '01', amount: 100 });
    expect(result.status).toBe('processing'); // 'enqueued' -> processing
  });

  it('NF-e em regime normal usa ICMS com CST/aliquota', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse(200, { id: 'inv-3', status: 'created' }));
    const business = registeredBusiness({ taxRegime: 'lucro_presumido' } as any);
    await service.emitNfe(business, order(), 'integ-10');
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(payload.items[0].taxes.icms).toMatchObject({ cst: 0, rate: 0.12 });
  });

  it('registra a empresa e persiste companyId/apiKey no fiscalConfig', async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse(201, { id: 'comp-new', apiCredentials: { apiKey: 'new-biz-key' } }),
    );
    const business = registeredBusiness({
      fiscalConfig: { nfse: { cnae: '6201500' } } as any,
    });

    await service.registerEmpresa(business);

    expect(fetchMock.mock.calls[0][0]).toContain('/companies');
    expect(businesses.update).toHaveBeenCalledWith(
      'business-1',
      expect.objectContaining({
        fiscalConfig: expect.objectContaining({
          spedy: expect.objectContaining({
            companyId: 'comp-new',
            apiKey: 'new-biz-key',
            registered: true,
          }),
        }),
      }),
    );
  });

  it('nao re-registra empresa ja registrada', async () => {
    await service.registerEmpresa(registeredBusiness());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(businesses.update).not.toHaveBeenCalled();
  });

  it('cancela NFS-e via DELETE no endpoint correto com justificativa', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse(200, {}));
    await service.cancel(
      { type: 'nfse', providerId: 'inv-1', business: registeredBusiness() },
      'cancelamento de teste',
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/service-invoices/inv-1');
    expect(init.method).toBe('DELETE');
    expect(JSON.parse(init.body)).toEqual({ justification: 'cancelamento de teste' });
  });

  it('propaga mensagem de erro da Spedy em respostas nao-ok', async () => {
    fetchMock.mockResolvedValueOnce(
      fakeResponse(422, { errors: [{ message: 'Certificado expirado' }] }),
    );
    await expect(
      service.emitNfse(registeredBusiness(), order(), 'integ-err'),
    ).rejects.toThrow('Certificado expirado');
  });

  it('testConnection retorna ok quando a chave owner esta presente e a Spedy responde', async () => {
    fetchMock.mockResolvedValueOnce(fakeResponse(200, { data: [] }));
    const res = await service.testConnection();
    expect(res.ok).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toContain('/companies');
  });

  it('isConfigured reflete a presenca da chave owner', () => {
    expect(service.isConfigured()).toBe(true);
    const semChave = new SpedyService(
      {
        get: jest.fn((key: string, fallback?: unknown) =>
          key === 'fiscal.spedyOwnerApiKey' ? '' : fallback,
        ),
      } as unknown as ConfigService,
      businesses as unknown as Repository<ErpBusiness>,
    );
    expect(semChave.isConfigured()).toBe(false);
  });
});
