/**
 * Catálogo unificado de agências pagadoras / gateways / adquirentes / bancos brasileiros
 * suportados pelo CampoPet para recebimento de vendas da loja (Vitrine e PDV).
 *
 * IMPORTANTE: As assinaturas do SaaS CampoPet permanecem isoladas em `server/saasBilling.ts`.
 */
import type {
  PaymentCheckoutMode,
  PaymentMethodKey,
  PaymentProviderCategory,
  PaymentProviderId,
} from '../types/domain.ts';

export interface PaymentCredentialFieldSpec {
  key: string;
  label: string;
  placeholder: string;
  secret: boolean;
  required: boolean;
  multiline?: boolean;
  helperText?: string;
}

export interface PaymentProviderSpec {
  id: PaymentProviderId;
  name: string;
  shortName: string;
  category: PaymentProviderCategory;
  categoryLabel: string;
  description: string;
  supportedMethods: PaymentMethodKey[];
  checkoutMode: PaymentCheckoutMode;
  requiresMtls: boolean;
  credentialFields: PaymentCredentialFieldSpec[];
  docsHint: string;
  defaultApiBaseUrl?: string;
  sandboxApiBaseUrl?: string;
}

export const PAYMENT_METHOD_LABELS: Record<PaymentMethodKey, string> = {
  pix: 'Pix Instantâneo',
  credit_card: 'Cartão de Crédito',
  debit_card: 'Cartão de Débito',
  boleto: 'Boleto Bancário',
  pay_on_delivery: 'Pagar na Entrega / Retirada',
};

export const PAYMENT_CATEGORY_LABELS: Record<PaymentProviderCategory, string> = {
  acquirer: 'Adquirentes & Maquininhas',
  gateway: 'Gateways & Bancos Digitais',
  bank: 'Bancos Brasileiros (API Pix/Boleto)',
  manual: 'Recebimento Manual',
};

function makeBankMtlsFields(
  bankLabel: string,
  extraFields: PaymentCredentialFieldSpec[] = [],
): PaymentCredentialFieldSpec[] {
  return [
    {
      key: 'clientId',
      label: 'Client ID (OAuth2)',
      placeholder: `Client ID da aplicação ${bankLabel}`,
      secret: false,
      required: true,
    },
    {
      key: 'clientSecret',
      label: 'Client Secret',
      placeholder: 'Informe o Client Secret',
      secret: true,
      required: true,
    },
    {
      key: 'pixKey',
      label: 'Chave Pix cadastrada na conta',
      placeholder: 'CNPJ, e-mail, celular ou chave aleatória',
      secret: false,
      required: false,
      helperText: 'Utilizada na geração de cobranças Pix dinâmicas (Cob).',
    },
    {
      key: 'certificatePem',
      label: 'Certificado mTLS (.crt / .pem)',
      placeholder: '-----BEGIN CERTIFICATE-----',
      secret: true,
      required: true,
      multiline: true,
      helperText: 'Armazenado criptografado no cofre privado do servidor.',
    },
    {
      key: 'privateKeyPem',
      label: 'Chave Privada mTLS (.key / .pem)',
      placeholder: '-----BEGIN PRIVATE KEY-----',
      secret: true,
      required: true,
      multiline: true,
      helperText: 'Nunca reexibida após salva.',
    },
    {
      key: 'webhookSecret',
      label: 'Segredo de validação do Webhook (opcional)',
      placeholder: 'Token ou segredo HMAC configurado no portal',
      secret: true,
      required: false,
    },
    ...extraFields,
  ];
}

export const PAYMENT_PROVIDERS_REGISTRY: Record<PaymentProviderId, PaymentProviderSpec> = {
  stone: {
    id: 'stone',
    name: 'Stone / Pagar.me',
    shortName: 'Stone',
    category: 'acquirer',
    categoryLabel: 'Adquirente',
    description: 'Checkout transparente com Pix, cartão de crédito/débito e boleto via API Pagar.me v5.',
    supportedMethods: ['pix', 'credit_card', 'debit_card', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: false,
    docsHint: 'Portal Pagar.me / Stone > Configurações > Chaves de API (Secret Key sk_...).',
    defaultApiBaseUrl: 'https://api.pagar.me/core/v5',
    sandboxApiBaseUrl: 'https://api.pagar.me/core/v5',
    credentialFields: [
      { key: 'publicKey', label: 'Chave Pública (pk_...)', placeholder: 'pk_live_... ou pk_test_...', secret: false, required: false },
      { key: 'apiKey', label: 'Secret Key (sk_...)', placeholder: 'sk_live_... ou sk_test_...', secret: true, required: true },
      { key: 'accountId', label: 'Account ID / Affiliation Code', placeholder: 'acc_...', secret: false, required: false },
      { key: 'webhookSecret', label: 'Webhook Secret (HMAC)', placeholder: 'Segredo para validar notificações', secret: true, required: false },
    ],
  },
  infinitepay: {
    id: 'infinitepay',
    name: 'InfinitePay',
    shortName: 'InfinitePay',
    category: 'acquirer',
    categoryLabel: 'Adquirente',
    description: 'Checkout hospedado InfinitePay (Pix e Cartão) com redirecionamento seguro e retorno automático.',
    supportedMethods: ['pix', 'credit_card', 'debit_card'],
    checkoutMode: 'redirect',
    requiresMtls: false,
    docsHint: 'App InfinitePay > sua InfiniteTag. A confirmação do pagamento é consultada na API oficial.',
    defaultApiBaseUrl: 'https://api.checkout.infinitepay.io',
    sandboxApiBaseUrl: 'https://api.checkout.infinitepay.io',
    credentialFields: [
      { key: 'handle', label: 'InfiniteTag / Handle da Loja', placeholder: 'ex: minhaloja (sem $)', secret: false, required: true },
      { key: 'apiKey', label: 'API Key (opcional)', placeholder: 'Chave X-Api-Key, se a conta tiver', secret: true, required: false },
    ],
  },
  pagbank: {
    id: 'pagbank',
    name: 'PagBank / PagSeguro',
    shortName: 'PagBank',
    category: 'acquirer',
    categoryLabel: 'Adquirente',
    description: 'Receba via Pix, Cartão (transparente ou link) e Boleto usando sua conta PagBank.',
    supportedMethods: ['pix', 'credit_card', 'debit_card', 'boleto'],
    checkoutMode: 'hybrid',
    requiresMtls: false,
    docsHint: 'PagBank Empresas > Vendas Online > Integrações > Gerar Token.',
    defaultApiBaseUrl: 'https://api.pagseguro.com',
    sandboxApiBaseUrl: 'https://sandbox.api.pagseguro.com',
    credentialFields: [
      { key: 'publicKey', label: 'Chave Pública PagBank', placeholder: 'PUB_...', secret: false, required: false },
      { key: 'accessToken', label: 'Token Bearer PagBank', placeholder: 'Bearer token da conta', secret: true, required: true },
      { key: 'webhookSecret', label: 'Webhook Secret (opcional)', placeholder: 'Segredo de verificação', secret: true, required: false },
    ],
  },
  mercadopago: {
    id: 'mercadopago',
    name: 'Mercado Pago',
    shortName: 'Mercado Pago',
    category: 'gateway',
    categoryLabel: 'Gateway',
    description: 'Pix QR Code dinâmico, Checkout Pro (Cartão/Débito/Boleto) e conciliação automática.',
    supportedMethods: ['pix', 'credit_card', 'debit_card', 'boleto'],
    checkoutMode: 'hybrid',
    requiresMtls: false,
    docsHint: 'Mercado Pago Developers > Suas Integrações > Credenciais de Produção ou Teste.',
    defaultApiBaseUrl: 'https://api.mercadopago.com',
    sandboxApiBaseUrl: 'https://api.mercadopago.com',
    credentialFields: [
      { key: 'publicKey', label: 'Public Key', placeholder: 'APP_USR-... ou TEST-...', secret: false, required: true },
      { key: 'accessToken', label: 'Access Token', placeholder: 'APP_USR-... ou TEST-...', secret: true, required: true },
      { key: 'webhookSecret', label: 'Assinatura Secreta do Webhook', placeholder: 'Opcional — recomendável em produção', secret: true, required: false },
    ],
  },
  asaas: {
    id: 'asaas',
    name: 'Asaas',
    shortName: 'Asaas',
    category: 'gateway',
    categoryLabel: 'Gateway',
    description: 'Cobranças Pix, Boleto registrado e Cartão de Crédito com baixa automática via webhook.',
    supportedMethods: ['pix', 'credit_card', 'boleto'],
    checkoutMode: 'hybrid',
    requiresMtls: false,
    docsHint: 'Asaas > Configurações > Integrações > Chave de API ($aact_...).',
    defaultApiBaseUrl: 'https://api.asaas.com/v3',
    sandboxApiBaseUrl: 'https://sandbox.asaas.com/api/v3',
    credentialFields: [
      { key: 'apiKey', label: 'Chave de API Asaas ($aact_...)', placeholder: '$aact_...', secret: true, required: true },
      { key: 'webhookSecret', label: 'Token do Webhook (asaas-access-token)', placeholder: 'Token configurado no webhook Asaas', secret: true, required: false },
    ],
  },
  efi: {
    id: 'efi',
    name: 'Efí Bank (Gerencianet)',
    shortName: 'Efí Bank',
    category: 'gateway',
    categoryLabel: 'Gateway / Banco',
    description: 'Pix com QR Code dinâmico e baixa automática pela API da Efí. Boleto e cartão ainda não estão disponíveis em produção.',
    supportedMethods: ['pix', 'credit_card', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: true,
    docsHint: 'Conta Efí > API > Aplicações > Client ID, Client Secret e Certificado. Libere os escopos cob.write, cob.read, webhook.write e webhook.read; o arquivo .p12 precisa ser convertido para .pem.',
    defaultApiBaseUrl: 'https://pix.api.efipay.com.br',
    sandboxApiBaseUrl: 'https://pix-h.api.efipay.com.br',
    credentialFields: makeBankMtlsFields('Efí Bank'),
  },
  banco_inter: {
    id: 'banco_inter',
    name: 'Banco Inter Empresas',
    shortName: 'Banco Inter',
    category: 'bank',
    categoryLabel: 'Banco API',
    description: 'Pix na chave da loja, com conferência manual do recebimento. A cobrança pela API do banco ainda não está disponível.',
    supportedMethods: ['pix', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: true,
    docsHint: 'Inter Empresas > Soluções para sua empresa > Integrações API (Certificado .crt + .key).',
    defaultApiBaseUrl: 'https://cdpj.partners.bancointer.com.br',
    sandboxApiBaseUrl: 'https://cdpj-sandbox.partners.uatinter.co',
    credentialFields: makeBankMtlsFields('Banco Inter', [
      { key: 'accountNumber', label: 'Conta Corrente (opcional)', placeholder: 'Número da conta PJ', secret: false, required: false },
    ]),
  },
  c6_bank: {
    id: 'c6_bank',
    name: 'C6 Bank Empresas',
    shortName: 'C6 Bank',
    category: 'bank',
    categoryLabel: 'Banco API',
    description: 'Pix na chave da loja, com conferência manual do recebimento. A cobrança pela API do banco ainda não está disponível.',
    supportedMethods: ['pix', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: true,
    docsHint: 'Portal C6 Developers > Credenciais OAuth2 + Certificado mTLS.',
    defaultApiBaseUrl: 'https://baas-api.c6bank.info',
    sandboxApiBaseUrl: 'https://baas-api-sandbox.c6bank.info',
    credentialFields: makeBankMtlsFields('C6 Bank'),
  },
  sicoob: {
    id: 'sicoob',
    name: 'Sicoob',
    shortName: 'Sicoob',
    category: 'bank',
    categoryLabel: 'Cooperativa / Banco API',
    description: 'Pix na chave da loja, com conferência manual do recebimento. A cobrança pela API do banco ainda não está disponível.',
    supportedMethods: ['pix', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: true,
    docsHint: 'Portal Developers Sicoob > Aplicações > Client ID + Certificado ICP-Brasil/mTLS.',
    defaultApiBaseUrl: 'https://api.sicoob.com.br',
    sandboxApiBaseUrl: 'https://sandbox.sicoob.com.br',
    credentialFields: makeBankMtlsFields('Sicoob', [
      { key: 'coopNumber', label: 'Número da Cooperativa / Contrato', placeholder: 'Ex: 3001', secret: false, required: false },
    ]),
  },
  sicredi: {
    id: 'sicredi',
    name: 'Sicredi',
    shortName: 'Sicredi',
    category: 'bank',
    categoryLabel: 'Cooperativa / Banco API',
    description: 'Pix na chave da loja, com conferência manual do recebimento. A cobrança pela API do banco ainda não está disponível.',
    supportedMethods: ['pix', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: true,
    docsHint: 'Sicredi Developers > Credenciais API Pix/Cobrança + Certificado mTLS.',
    defaultApiBaseUrl: 'https://api-pix.sicredi.com.br',
    sandboxApiBaseUrl: 'https://api-pix-h.sicredi.com.br',
    credentialFields: makeBankMtlsFields('Sicredi', [
      { key: 'cooperativa', label: 'Código da Cooperativa', placeholder: '4 dígitos', secret: false, required: false },
      { key: 'posto', label: 'Posto / Beneficiário', placeholder: 'Código do posto', secret: false, required: false },
    ]),
  },
  banco_do_brasil: {
    id: 'banco_do_brasil',
    name: 'Banco do Brasil',
    shortName: 'Banco do Brasil',
    category: 'bank',
    categoryLabel: 'Banco API',
    description: 'Pix na chave da loja, com conferência manual do recebimento. A cobrança pela API do banco ainda não está disponível.',
    supportedMethods: ['pix', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: true,
    docsHint: 'Portal Developers BB > Minhas Aplicações > gw-dev-app-key + OAuth2 + mTLS.',
    defaultApiBaseUrl: 'https://api-pix.bb.com.br',
    sandboxApiBaseUrl: 'https://api-pix.hm.bb.com.br',
    credentialFields: makeBankMtlsFields('Banco do Brasil', [
      { key: 'appKey', label: 'Developer Application Key (gw-dev-app-key)', placeholder: 'Chave da aplicação BB', secret: true, required: true },
      { key: 'convenio', label: 'Número do Convênio (Boleto)', placeholder: 'Opcional para boletos', secret: false, required: false },
    ]),
  },
  itau: {
    id: 'itau',
    name: 'Itaú Empresas',
    shortName: 'Itaú',
    category: 'bank',
    categoryLabel: 'Banco API',
    description: 'Pix na chave da loja, com conferência manual do recebimento. A cobrança pela API do banco ainda não está disponível.',
    supportedMethods: ['pix', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: true,
    docsHint: 'Itaú Developers > Credenciais Produção/Sandbox + Certificado mTLS.',
    defaultApiBaseUrl: 'https://secure.api.itau',
    sandboxApiBaseUrl: 'https://sandbox.devportal.itau.com.br',
    credentialFields: makeBankMtlsFields('Itaú'),
  },
  bradesco: {
    id: 'bradesco',
    name: 'Bradesco Empresas',
    shortName: 'Bradesco',
    category: 'bank',
    categoryLabel: 'Banco API',
    description: 'Pix na chave da loja, com conferência manual do recebimento. A cobrança pela API do banco ainda não está disponível.',
    supportedMethods: ['pix', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: true,
    docsHint: 'Bradesco APIs > Credenciais OAuth2 + Certificado Digital mTLS.',
    defaultApiBaseUrl: 'https://openapi.bradesco.com.br',
    sandboxApiBaseUrl: 'https://proxy.api.prebanco.com.br',
    credentialFields: makeBankMtlsFields('Bradesco'),
  },
  santander: {
    id: 'santander',
    name: 'Santander Empresas',
    shortName: 'Santander',
    category: 'bank',
    categoryLabel: 'Banco API',
    description: 'Pix na chave da loja, com conferência manual do recebimento. A cobrança pela API do banco ainda não está disponível.',
    supportedMethods: ['pix', 'boleto'],
    checkoutMode: 'transparent',
    requiresMtls: true,
    docsHint: 'Santander Developer Portal > Workspace Pix/Boleto + mTLS.',
    defaultApiBaseUrl: 'https://trust-pix.santander.com.br',
    sandboxApiBaseUrl: 'https://trust-pix-h.santander.com.br',
    credentialFields: makeBankMtlsFields('Santander', [
      { key: 'workspaceId', label: 'Workspace ID (opcional)', placeholder: 'ID do workspace Santander', secret: false, required: false },
    ]),
  },
  custom_pix_manual: {
    id: 'custom_pix_manual',
    name: 'Pix Manual / Chave Própria',
    shortName: 'Pix Manual',
    category: 'manual',
    categoryLabel: 'Manual',
    description: 'Gera QR Code EMV (BR Code) com sua própria chave Pix — confirmação manual pelo lojista sem taxa de gateway.',
    supportedMethods: ['pix', 'pay_on_delivery'],
    checkoutMode: 'manual',
    requiresMtls: false,
    docsHint: 'Informe sua chave Pix (CNPJ, e-mail, telefone ou aleatória) e o nome do recebedor.',
    credentialFields: [
      { key: 'pixKey', label: 'Chave Pix da Loja', placeholder: 'CNPJ, e-mail, +55... ou chave aleatória', secret: false, required: true },
      { key: 'pixBeneficiaryName', label: 'Nome do Beneficiário (até 25 chars)', placeholder: 'Ex: AGROPET CAMPO VERDE', secret: false, required: true },
      { key: 'pixCity', label: 'Cidade do Beneficiário (até 15 chars)', placeholder: 'Ex: RIBEIRAO PRETO', secret: false, required: true },
    ],
  },
};

export const PAYMENT_PROVIDERS_LIST: PaymentProviderSpec[] = Object.values(PAYMENT_PROVIDERS_REGISTRY);

export function isValidPaymentProviderId(value: unknown): value is PaymentProviderId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PAYMENT_PROVIDERS_REGISTRY, value);
}

export function getPaymentProviderSpec(id: PaymentProviderId): PaymentProviderSpec {
  return PAYMENT_PROVIDERS_REGISTRY[id] || PAYMENT_PROVIDERS_REGISTRY.custom_pix_manual;
}

export function filterSupportedMethodsForProvider(
  providerId: PaymentProviderId,
  requestedMethods: PaymentMethodKey[],
  allowPayOnDelivery: boolean,
): PaymentMethodKey[] {
  const spec = getPaymentProviderSpec(providerId);
  const allowed = new Set<PaymentMethodKey>(spec.supportedMethods);
  if (allowPayOnDelivery) {
    allowed.add('pay_on_delivery');
  }
  const unique = Array.from(new Set(requestedMethods.filter((m) => allowed.has(m))));
  if (unique.length === 0) {
    return [spec.supportedMethods[0] || 'pix'];
  }
  return unique;
}
