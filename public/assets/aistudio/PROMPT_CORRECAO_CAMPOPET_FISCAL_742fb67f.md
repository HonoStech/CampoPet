# PROMPT DE CORREÇÃO — CAMPOPET | INTEGRAÇÃO FISCAL

Trabalhe no código-fonte existente do CampoPet. Use como especificação funcional e de regressão os arquivos:

- `tests/integration/harness.ts`
- `tests/integration/fiscal.integration.test.ts`

## Objetivo

Auditar e corrigir a implementação fiscal do CampoPet para que os comportamentos esperados pelos testes de integração sejam atendidos, preservando integralmente as funcionalidades existentes, a arquitetura, os contratos já utilizados pelo restante do sistema e os dados dos clientes.

**Importante:** os testes descrevem comportamentos esperados e hipóteses de falhas (F01–F26). Não presuma que todos os defeitos já estão confirmados na implementação. Inspecione o código real, reproduza cada cenário e corrija a causa raiz. Não altere os testes apenas para fazê-los passar, exceto quando demonstrar que um teste contradiz o contrato oficial ou a regra de negócio; nesse caso, documente a evidência e proponha a alteração mínima.

## Regras obrigatórias de execução

1. Faça um inventário da estrutura do projeto e identifique os módulos responsáveis por emissão fiscal, PDV, pedidos, persistência, estoque, webhooks, exportação de XML e configuração fiscal.
2. Leia os arquivos relacionados antes de editar. Mapeie rotas, serviços, modelos, tipos, validações e integrações.
3. Não remova funcionalidades existentes nem faça reescritas amplas sem necessidade.
4. Não altere migrations antigas. Se houver necessidade de banco, crie migration nova, sequencial e compatível com os dados existentes.
5. Não grave `undefined` no Firestore. Omita propriedades ausentes ou use `FieldValue.delete()`/estratégia apropriada quando a intenção for remover um campo. Preserve valores válidos como `null`, `0`, `false` e string vazia quando forem semanticamente necessários.
6. Não exponha chaves, tokens, CSC, segredos ou dados sensíveis em respostas, logs ou mensagens de erro.
7. Não use credenciais reais nem emita documentos fiscais reais durante os testes. Utilize homologação/mock.
8. Antes de concluir, execute os testes existentes, verificações de tipos, lint e build disponíveis no repositório. Registre comandos e resultados reais. Não declare testes aprovados se não foram executados.
9. Faça alterações pequenas, rastreáveis e compatíveis. Não desative validações, não enfraqueça autenticação e não introduza dados fiscais fictícios em produção.
10. Preserve os arquivos de teste recebidos e acrescente testes quando necessário.

## Plano de correção — cenários F01 a F26

### A. Emissão, persistência e idempotência

- **F01:** garantir que uma emissão autorizada seja persistida e retorne HTTP 201 com o documento consistente.
- **F01b:** repetir a mesma venda/`clientTransactionId` não pode gerar uma segunda emissão no provedor.
- **F01c:** consulta de documento em processamento deve consultar/atualizar o estado corretamente e responder sem erro.
- **F02:** adequar o payload ao contrato público vigente da Notaas. Validar endpoint e campos obrigatórios, incluindo `naturezaOperacao`, `pagamentos` e, por item, descrição, quantidade, valor unitário e valor total. Confirmar os nomes exatos na documentação oficial/SDK utilizado no projeto; não inventar campos.
- **F03:** garantir consistência contábil entre itens, descontos, frete/acréscimos quando aplicáveis e total enviado. Usar aritmética decimal/centavos para evitar erros de ponto flutuante. Validar arredondamentos e rejeitar divergências antes do envio.
- **F04:** ao vender produto importado por XML de fornecedor, calcular/aplicar CFOP de saída adequado à operação, UF, regime tributário e natureza da venda. Não reutilizar automaticamente CFOP de entrada.
- **F05:** a emissão de NFC-e originada da tela de Pedidos deve montar itens completos com descrição, NCM e CFOP, resolvendo os dados a partir do produto/variante e validando campos obrigatórios.
- **F06:** duas requisições simultâneas da mesma venda devem resultar em uma única emissão. Implementar idempotência atômica no banco (transação/lock/registro de operação), com chave estável por loja e venda; não depender apenas de cache em memória.
- **F07:** permitir nova tentativa após rejeição somente depois de corrigida a causa, mantendo histórico das tentativas e evitando duplicidade de documento autorizado. Definir estados e transições válidas.
- **F08:** em indisponibilidade/timeout/HTTP 5xx do provedor, persistir operação/documento pendente ou com falha recuperável, preservar a numeração de forma segura e permitir reprocessamento sem duplicar emissão. Tratar resultado ambíguo de timeout consultando o provedor antes de reenviar.
- **F09:** contabilizar a cota fiscal mensal uma única vez por documento efetivamente emitido, com operação atômica e proteção contra retries/webhooks duplicados.
- **F10:** bloquear emissão de NF-e modelo 55 sem CPF/CNPJ válido do destinatário, antes de chamar o provedor; diferenciar requisitos de NF-e e NFC-e.
- **F11:** para regime regular, montar grupos IBS/CBS de acordo com a legislação vigente, schema fiscal aplicável e contrato do provedor. Não inventar alíquotas ou valores; validar parametrização e manter compatibilidade com regimes que não exigem esses grupos.

### B. Cancelamento, numeração e segurança de estado

- **F12:** resposta HTTP 200 do provedor não significa cancelamento autorizado. Só atualizar o documento para cancelado quando o retorno fiscal confirmar sucesso/autorização. Em rejeição, preservar estado anterior e registrar código/motivo.
- **F13:** números inutilizados nunca podem ser reutilizados. Fazer controle transacional de série/modelo/faixa e impedir sobreposição ou concorrência.
- Validar justificativa, permissões e estado do documento em cancelamentos e inutilizações. Caixa/usuário sem permissão não pode executar operações administrativas.

### C. Webhooks Notaas

- **F14:** quando o segredo estiver ausente, rejeitar webhooks anônimos, salvo se houver mecanismo oficial de autenticação alternativo comprovado e validado.
- **F15:** validar o formato oficial do webhook e assinatura HMAC SHA-256 sobre o corpo bruto, comparando em tempo constante. Validar cabeçalhos e eventos conforme documentação da Notaas.
- **F16:** não descartar eventos legítimos diferentes apenas porque pertencem ao mesmo documento. A deduplicação deve usar identificador único de entrega/evento, quando fornecido, e não somente ID da nota.
- **F17:** aplicar máquina de estados monotônica: evento atrasado não pode regredir documento autorizado/cancelado para processamento ou outro estado anterior. Respeitar transições fiscais válidas.
- **F18:** só marcar evento como processado depois de persistir com sucesso seus efeitos. Se a gravação falhar, permitir retry seguro. Idealmente usar inbox/idempotência e atualização atômica.

### D. Notas de entrada, XML, estoque e rastreabilidade

- **F19:** consulta DF-e deve tolerar documento-resumo sem XML, sem derrubar a consulta nem tentar parsear conteúdo inexistente.
- **F20:** integrar a mesma nota de entrada mais de uma vez não pode duplicar estoque. Usar chave de acesso + item/identificador de integração com persistência atômica.
- **F21:** cada elemento `<rastro>` do XML deve gerar seu lote correspondente, com quantidade, número do lote e validade corretos. Validar soma das quantidades dos lotes contra a quantidade do item e manter rastreabilidade/FEFO.
- Validar XML com parser seguro, limites de tamanho e tratamento de XML malformado. Não confiar em valores do XML sem validação.

### E. Exportação de XML e datas

- **F22:** determinar o mês fiscal com fuso `America/Sao_Paulo`, inclusive documentos próximos da meia-noite e da virada do mês. Evitar conversões UTC que coloquem o documento no mês errado.
- **F23:** exportar todos os documentos do mês, inclusive acima de 500 registros. Implementar paginação completa/consulta em lotes, sem truncar resultados e respeitando limites de memória.
- **F24:** nunca fabricar XML autorizado para documento rejeitado, pendente ou sem XML autorizado real. Se o XML não estiver disponível, informar ausência/erro ou incluir somente o conteúdo legítimo armazenado/obtido do provedor.

### F. CNPJ alfanumérico

- **F25:** atualizar parser de XML/chave de acesso para aceitar os formatos alfanuméricos de CNPJ aplicáveis a partir da vigência legal indicada pelo projeto, sem quebrar CNPJs numéricos antigos. Validar conforme especificação oficial vigente.
- **F26:** sincronização de empresa deve aceitar e normalizar CNPJ alfanumérico, mantendo pontuação/apresentação de forma consistente e validando o identificador segundo a regra oficial. Não converter letras em números nem rejeitar indevidamente o novo formato.

## Segurança e testes de controle

Preserve e valide também os controles já descritos no arquivo de testes:

- Sem token: HTTP 401; usuário de outra loja: HTTP 403.
- Segredos fiscais armazenados cifrados e nunca devolvidos pela API.
- Perfil de caixa sem permissão para cancelar nota.
- Justificativa de cancelamento curta recusada.
- Webhook com segredo configurado deve rejeitar segredo incorreto.
- Rejeição SEFAZ deve ser persistida com código e mensagem amigável.
- Verificar isolamento multi-loja/organização em todas as rotas fiscais.

## Atenção ao próprio harness

O `harness.ts` substitui partes do Firebase Admin por um Firestore em memória. Revise se a simulação representa adequadamente as operações usadas pela aplicação. Em especial, avalie limites da simulação de consultas, ordenação, transações, batches, `FieldValue`, concorrência e paginação. Não interprete o comportamento simplificado do mock como garantia de comportamento idêntico ao Firestore real.

O harness comenta que serializa transações em um cenário favorável à aplicação; portanto, acrescente testes de concorrência e, quando viável, testes de integração em emulador Firestore para validar atomicidade e conflitos reais. Verifique também se o mock HTTP captura erros de rede/timeout e respostas não JSON sem encerrar o processo indevidamente.

## Entregáveis obrigatórios

Ao terminar, forneça:

1. Lista dos arquivos analisados e dos arquivos alterados.
2. Diagnóstico por cenário F01–F26: confirmado, corrigido, não reproduzido ou bloqueado por falta de requisito/documentação.
3. Causa raiz de cada falha confirmada.
4. Descrição objetiva das correções e impactos no fluxo fiscal.
5. Resultado real dos testes: comando, quantidade aprovada/reprovada e logs relevantes.
6. Resultado de typecheck, lint e build.
7. Migrations novas, se houver, com justificativa.
8. Pontos ainda pendentes e riscos que dependem de homologação/validação contábil ou fiscal.
9. Não remover nem reduzir os testes para produzir aprovação artificial.
10. Entregar o projeto completo atualizado em arquivo compactado, mantendo todos os arquivos e funcionalidades existentes.

**Critério de aceite:** todos os cenários aplicáveis devem passar sem enfraquecer controles de segurança, sem duplicar emissão/estoque, sem inventar XML autorizado e sem alterar indevidamente valores fiscais. Qualquer cenário não executado deve ser identificado claramente como não validado.
