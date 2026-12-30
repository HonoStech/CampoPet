import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { deleteApp, getApps } from 'firebase/app';
import { createElement, type ComponentProps, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuditList } from '../../components/AuditList.tsx';
import { ControlledView } from '../../components/ControlledView.tsx';
import { CustomersView } from '../../components/CustomersView.tsx';
import { FinancialView } from '../../components/FinancialView.tsx';
import { FiscalHubView } from '../../components/FiscalHubView.tsx';
import { OrdersView } from '../../components/OrdersView.tsx';
import { SaleReceipt } from '../../components/SaleReceipt.tsx';
import { SettingsAccessView } from '../../components/SettingsAccessView.tsx';
import { StockView } from '../../components/StockView.tsx';
import { SuperAdminView } from '../../components/SuperAdminView.tsx';
import { TeamPanel } from '../../components/TeamPanel.tsx';
import type { UserRole } from '../../types/domain.ts';
import { can } from '../permissions.ts';

/** O que a tela mostra ao abrir. O servidor e as regras do banco têm os próprios testes: aqui é só o que aparece. */
const show = (element: ReactElement) => renderToStaticMarkup(element).replace(/<!-- -->/g, '');
const done = async () => undefined;
const base = { storeId: 'loja', onRefresh: done };
const PERSON = { name: 'Maria Aparecida Souza', cpf: '529.982.247-25', phone: '(62) 99876-5432', street: 'Rua das Flores' };
const CONTACT = ['99876', 'Flores', 'maria.souza@'];

const has = (html: string, texts: string[], screen: string) => {
  for (const text of texts) assert.ok(html.includes(text), `${screen} deveria mostrar "${text}"`);
};
const lacks = (html: string, texts: string[], screen: string) => {
  for (const text of texts) assert.ok(!html.includes(text), `${screen} não deveria mostrar "${text}"`);
};

/** Nome, CPF e CNPJ aparecem para qualquer cargo. Telefone, e-mail e endereço esperam o botão "Mostrar dados". */
const showsPerson = (html: string, screen: string, visible = [PERSON.name]) => {
  has(html, visible, screen);
  lacks(html, CONTACT, screen);
};

const customer = {
  id: 'c1', name: PERSON.name, document: PERSON.cpf, whatsapp: PERSON.phone, email: 'maria.souza@exemplo.com', street: PERSON.street, number: '12',
  neighborhood: 'Centro', city: 'Goiânia', state: 'GO', type: 'pf', creditLimit: 500, creditUsed: 100, active: true, pets: [], animals: [], tags: [],
};
const TODAY = '2026-12-30T12:00:00.000Z';

after(async () => {
  await Promise.all(getApps().map((app) => deleteApp(app)));
});

test('TELA-01: a central fiscal abre só o que cada cargo faz', () => {
  const hub = (role: UserRole, hasFiscalFeature = true) =>
    show(
      createElement(FiscalHubView, {
        ...base, role, hasFiscalFeature, currentStore: null, inboundSignal: 0, variants: [], fiscalQuota: 100, onEntitlementError: () => undefined,
        fiscalDocuments: [{
          id: 'n1', number: 7, series: 1, model: '65', status: 'authorized', totalBrl: 10, customerName: PERSON.name, customerDocument: '52998224725',
          issuedAt: TODAY, createdAt: TODAY, items: [],
        }],
      } as unknown as ComponentProps<typeof FiscalHubView>),
    );
  for (const role of ['admin', 'manager'] as const) {
    const html = hub(role);
    has(html, ['Notas de serviço', 'Notas de compra', 'Impostos', 'Empresa e certificado', 'Emitir NFC-e / NF-e', 'Devolução', 'XMLs do mês:'], role);
    showsPerson(html, role, [PERSON.name, PERSON.cpf]);
  }
  const cashier = hub('cashier');
  has(cashier, ['Notas emitidas', 'Pendências'], 'cashier');
  lacks(cashier, ['Notas de serviço', 'Notas de compra', 'Impostos', 'Empresa e certificado', 'Emitir NFC-e / NF-e', 'Devolução', 'XMLs do mês:', 'Testar conexão'], 'cashier');
  showsPerson(cashier, 'cashier', [PERSON.name, PERSON.cpf]);
  for (const hasFeature of [true, false]) {
    const stockist = hub('stockist', hasFeature);
    lacks(stockist, ['Notas emitidas', 'Pendências', 'Impostos', 'Empresa e certificado', PERSON.name, 'Emitir NFC-e / NF-e', 'Devolução', 'XMLs do mês:'], 'stockist');
  }
});

test('TELA-02: o gerente cuida do caixa e do estoque, e não mexe em dono nem em gerente', () => {
  const members = (['admin', 'manager', 'cashier', 'stockist'] as const).map((role) => ({
    id: role, uid: role, role, active: true, displayName: PERSON.name, email: 'maria.souza@exemplo.com', storeId: 'loja',
  }));
  const team = (role: UserRole, actorUid: string) =>
    show(createElement(TeamPanel, { ...base, members, invites: [], role, actorUid } as unknown as ComponentProps<typeof TeamPanel>));
  const buttons = (html: string) => (html.match(/>Desligar</g) || []).length;
  const manager = team('manager', 'manager');
  assert.equal(buttons(manager), 2, 'só o caixa e o estoquista');
  const inviteOptions = manager.slice(manager.indexOf('Perfil na loja'), manager.indexOf('Criar convite'));
  has(inviteOptions, ['value="cashier"', 'value="stockist"'], 'convite do gerente');
  lacks(inviteOptions, ['value="admin"', 'value="manager"'], 'convite do gerente');
  showsPerson(manager, 'equipe');
  assert.equal(buttons(team('admin', 'admin')), 3, 'o dono mexe em todos, menos nele');
  for (const role of ['cashier', 'stockist'] as const) {
    const html = team(role, role);
    lacks(html, ['Criar convite', 'Desligar', '<table'], role);
  }
});

test('TELA-03: nas configurações, o gerente vê só a equipe e a própria segurança', () => {
  const settings = (effectiveRole: UserRole) =>
    show(
      createElement(SettingsAccessView, {
        ...base, storeName: 'Loja', currentStore: null, mainSettings: null, usersList: [], storeInvites: [], auditLogs: [], effectiveRole, actorUid: 'u', actorEmail: '', onNavigate: () => undefined,
      }),
    );
  const ownerOnly = ['Dados da Loja', 'Pagamentos', 'Auditoria', 'Meu Plano'];
  has(settings('admin'), [...ownerOnly, 'Equipe', 'Segurança'], 'dono');
  const manager = settings('manager');
  has(manager, ['Equipe', 'Segurança', 'Criar convite'], 'gerente');
  lacks(manager, ownerOnly, 'gerente');
});

test('TELA-04: só o dono ajusta o estoque; caixa consulta e estoquista recebe nota', () => {
  const stock = (role: UserRole) =>
    show(
      createElement(StockView, {
        ...base, variants: [], batches: [], movements: [], actorUid: 'u', actorName: 'U', readOnly: !can(role, 'adjustStock'), canReceive: can(role, 'receiveNotes'),
      }),
    );
  for (const role of ['admin', 'manager', 'stockist'] as const) has(stock(role), ['Importar XML Fornecedor'], role);
  lacks(stock('cashier'), ['Importar XML Fornecedor'], 'cashier');
});

test('TELA-05: a Curva ABC do estoque aparece só no plano Pro; a sugestão de compra, em todos', () => {
  const stock = (hasAbcCurve: boolean) =>
    show(createElement(StockView, { ...base, variants: [], batches: [], movements: [], actorUid: 'u', actorName: 'U', initialTab: 'abc', hasAbcCurve }));
  has(stock(true), ['Curva ABC', 'Sugestão de compra'], 'Pro');
  has(stock(false), ['Sugestão de compra'], 'Starter e Essential');
  lacks(stock(false), ['Curva ABC'], 'Starter e Essential');
});

test('MASCARA-02: clientes, pedidos, financeiro e receitas mostram o nome e o documento, e escondem o contato e o endereço', () => {
  const customers = [customer];
  showsPerson(show(createElement(CustomersView, { ...base, customers, effectiveRole: 'admin', actorUid: 'u' } as unknown as ComponentProps<typeof CustomersView>)), 'clientes');
  showsPerson(
    show(
      createElement(OrdersView, {
        ...base,
        orders: [{
          id: 'p1', orderNumber: '10', customerName: PERSON.name, customerPhone: PERSON.phone, deliveryAddress: `${PERSON.street}, 12`, fulfillmentType: 'entrega',
          status: 'novo', paymentStatus: 'pending', paymentMethod: 'pix', channel: 'storefront', items: [], totalBrl: 10, subtotalBrl: 10, deliveryFeeBrl: 0, createdAt: TODAY,
        }],
      } as unknown as ComponentProps<typeof OrdersView>),
    ),
    'pedidos',
  );
  showsPerson(
    show(
      createElement(FinancialView, {
        ...base, customers, hasFinancialFeature: true, onEntitlementError: () => undefined,
        entries: [{ id: 'e1', type: 'crediario', status: 'pendente', counterpartyName: PERSON.name, description: 'Fiado', category: 'Vendas', amountBrl: 10, dueDate: '2026-12-31', createdAt: TODAY }],
      } as unknown as ComponentProps<typeof FinancialView>),
    ),
    'financeiro',
  );
  showsPerson(
    show(
      createElement(ControlledView, {
        ...base, products: [], variants: [], batches: [], customers, actorUid: 'u', actorName: 'U',
        records: [{ id: 'r1', professionalName: PERSON.name, professionalRegistry: 'CRMV-GO 52998', customerName: PERSON.name, customerDocument: PERSON.cpf, productName: 'Item', qty: 1, createdAt: TODAY, dispensedAt: TODAY }],
      } as unknown as ComponentProps<typeof ControlledView>),
    ),
    'receitas',
    [PERSON.name, PERSON.cpf, 'CRMV-GO 52998'],
  );
  const audit = show(
    createElement(AuditList, {
      rows: [{ id: 'a1', action: 'convite', summary: 'Convite para maria.souza@exemplo.com', actorEmail: 'maria.souza@exemplo.com', createdAt: TODAY }],
    } as unknown as ComponentProps<typeof AuditList>),
  );
  lacks(audit, CONTACT, 'auditoria');
  has(audit, ['ma***@exemplo.com'], 'auditoria');
});

test('MASCARA-03: a lista de lojas do administrador geral abre com o responsável e o CNPJ à vista, e com o e-mail e o telefone escondidos', () => {
  const html = show(
    createElement(SuperAdminView, {
      stores: [{
        id: 'loja', name: 'Loja Teste', status: 'active', plan: 'pro', cityUf: 'Goiânia/GO', ownerName: PERSON.name, ownerEmail: 'maria.souza@exemplo.com',
        contactPhone: PERSON.phone, cnpj: '11.222.333/0001-81', maxUsers: 5,
      }],
      invites: [], usersList: [], actorUid: 'u', onRefresh: done, onOpenDemoStore: done, onOpenCustomerDemo: done, openingDemo: false,
    } as unknown as ComponentProps<typeof SuperAdminView>),
  );
  showsPerson(html, 'lojas', ['Loja Teste', PERSON.name, '11.222.333/0001-81']);
});

test('MASCARA-04: o comprovante impresso traz a loja, o CNPJ dela e o nome e o CPF do cliente', () => {
  const receipt = {
    orderNumber: 'PDV-1', createdAtIso: TODAY, customerName: PERSON.name, customerDocument: '52998224725', paymentMethod: 'Pix',
    items: [{ name: 'Coleira', label: 'M', qty: 1, unitPrice: 10, isBulk: false }], subtotalBrl: 10, discountBrl: 0, totalBrl: 10,
  };
  const print = (sale: typeof receipt) => show(createElement(SaleReceipt, { receipt: sale, storeTitle: 'Loja Teste', storeCnpj: '11.222.333/0001-81', storeCityUf: 'Goiânia/GO' }));
  has(print(receipt), ['Loja Teste', '11.222.333/0001-81', PERSON.name, PERSON.cpf], 'comprovante');
  lacks(print({ ...receipt, customerName: 'Consumidor Final', customerDocument: '' }), ['CPF/CNPJ'], 'comprovante sem cliente');
});
