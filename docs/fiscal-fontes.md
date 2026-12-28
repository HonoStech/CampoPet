# Fontes das regras fiscais

De onde vem cada tabela e regra que o CampoPet usa para emitir notas. Pesquisa de 26/12/2026.
Quando uma regra mudar, é o arquivo da coluna "Onde está" que precisa ser atualizado.

## Tabelas

| O quê | Origem | Versão | Onde está |
|---|---|---|---|
| Municípios (5.571) e códigos de estado | IBGE, pela biblioteca `@brasil-fiscal/nfe` | 2.0.9 | `server/municipios.ts` |
| Endereços da SEFAZ por estado, modelo e ambiente, incluindo contingência | Portal Nacional da NF-e e SVRS, pela mesma biblioteca; conferidos com outras quatro bibliotecas abertas | 2.0.9 | `server/sefaz/sefazGateway.ts` |
| Esquemas XSD da NF-e, NFC-e, eventos, inutilização e distribuição | Portal Nacional da NF-e, pela mesma biblioteca | 4.00 | `server/sefaz/xmlSchema.ts` |
| Certificados dos servidores do governo | ITI (raízes da ICP-Brasil) e lista da Mozilla; conferidos por SHA-256 em duas cópias | dez/2026 | `server/sefaz/govServerCas.ts` |
| QR Code da NFC-e, versão 3 (sem CSC) | Manual do DANFE NFC-e e QR Code v6.1, Ato Técnico Conjunto 14/2026 | 6.1 | `server/sefaz/nfeXml.ts` |
| Alíquotas de IBS e CBS por vigência | LC 214/2025, arts. 343 a 347; Resolução do Senado 61/2026; NT 2025.002 v1.61 | dez/2026 | `src/lib/ibsCbsRates.ts` |
| Início da cobrança de IBS e CBS em 01/03/2027 | [Comunicado conjunto RFB/CGIBS de 23/12/2026](https://cgibs.gov.br/comite-gestor-do-ibs-e-receita-federal-emitem-comunicado-conjunto-sobre-adiamento-da-reforma-tributaria) | 23/12/2026 | `src/lib/ibsCbsRates.ts` |
| IBS e CBS no Simples Nacional | NT 2026.005 v1.01 | 1.01 | `server/sefaz/nfeMapper.ts` |
| Classificação de IBS/CBS (`cClassTrib`) e reduções | Informe Técnico 2025.002 v1.80 | 1.80 | `src/lib/ibsCbsRates.ts` |
| ICMS entre estados | Resoluções do Senado 22/1989 e 13/2012 | em vigor | `src/lib/ufFiscalRules.ts` |
| Serviços de pet shop e clínica | [Lista da LC 116/2003](https://www2.camara.leg.br/legin/fed/leicom/2003/leicomplementar-116-31-julho-2003-492028-normaatualizada-pl.html) e códigos de tributação nacional da NFS-e | dez/2026 | `src/lib/petServices.ts` |
| ISS e adesão de cada município à NFS-e nacional | Consulta ao vivo ao sistema nacional, guardada por um dia | na hora | `server/nfse.ts` |
| Prazos da ciência (10 dias) e da confirmação ou recusa da compra (90 dias), contados da autorização | [Ato Conjunto RFB/CGIBS 12/2026](https://cgibs.gov.br), art. 12, II; NT 2020.001 v1.60 e Ajuste SINIEF 14/2026, lidos só em resumo | dez/2026 | `server/sefaz/inboundXml.ts` |
| Busca das notas contra o CNPJ: espera de uma hora quando não há novidade | NT 2014.002 e MOC 7.0 | dez/2026 | `server/sefaz/sefazGateway.ts` |
| Orientação para cada rejeição da SEFAZ | Notas técnicas da NF-e | dez/2026 | `server/sefaz/rejections.ts` |

NCM, CFOP, CST e CSOSN vêm do cadastro de cada produto. O sistema confere o formato e a coerência; quem confirma o enquadramento é o contador da loja.

## Programas de terceiros

Todos permitem uso comercial.

| Pacote | Versão | Licença | Para quê |
|---|---|---|---|
| [`@brasil-fiscal/core`](https://github.com/brasil-fiscal/core) | 1.9.0 | MIT | Assinatura digital |
| [`@brasil-fiscal/nfe`](https://github.com/brasil-fiscal/nfe) | 2.0.9 | MIT | XML, eventos e endereços da NF-e e da NFC-e |
| [`@brasil-fiscal/nfse`](https://github.com/brasil-fiscal/nfse) | 1.4.0 | MIT | NFS-e nacional |
| `node-forge` | 1.4.5 | BSD-3-Clause | Leitura do certificado A1 |
| `xmllint-wasm` | 5.3.0 | MIT | Conferência pelos esquemas oficiais |
| `pdfkit`, `qrcode` | 0.21.0, 1.5.4 | MIT | PDF da nota e QR Code |
| [`web-push`](https://github.com/web-push-libs/web-push) | 4.0.0 | MPL-2.0 | Notificação no aparelho |

As versões são fixas de propósito: uma atualização muda o que é enviado ao governo e precisa passar de novo pelos testes e pela homologação.

Consultadas só para comparação, sem copiar código: sped-nfe, node-sped-nfe, sinete, nfewizard, fiscal-nfe-nfse, open-nfse e ACBr.

## O que o sistema não faz

- ICMS-ST calculado na venda e DIFAL do regime regular: a nota é recusada com a explicação, em vez de sair errada.
- Simples acima do sublimite estadual (CRT 2).
- NFS-e de município que só aceita o sistema da própria prefeitura, quando a loja é do regime regular.
- NFS-e do Simples a partir de 01/03/2027: a biblioteca ainda não gera os campos novos.
- CT-e e NFS-e recebidos: só as NF-e contra o CNPJ da loja são captadas.
- Trocar mais de uma vez a resposta sobre uma compra (confirmar, recusar e confirmar de novo).
- SPED, eSocial, SNGPC e outras obrigações que não são nota fiscal.
