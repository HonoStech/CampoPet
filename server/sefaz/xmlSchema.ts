/** Confere o XML pelos esquemas oficiais da SEFAZ antes do envio, para o erro aparecer aqui e não como rejeição. */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { memoryPages, validateXML } from 'xmllint-wasm';
import { FiscalError } from '../fiscalErrors.ts';

const require = createRequire(import.meta.url);
const SCHEMA_DIR = path.join(path.dirname(require.resolve('@brasil-fiscal/nfe/package.json')), 'schemas');

interface SchemaFile {
  fileName: string;
  contents: string;
}

const loaded = new Map<string, Promise<SchemaFile[]>>();

/** O esquema pedido e os que ele inclui, um por arquivo. */
function loadSchema(name: string): Promise<SchemaFile[]> {
  let files = loaded.get(name);
  if (!files) {
    files = (async () => {
      const found = new Map<string, string>();
      const queue = [name];
      for (let next = queue.shift(); next; next = queue.shift()) {
        if (found.has(next)) continue;
        const contents = await readFile(path.join(SCHEMA_DIR, path.basename(next)), 'utf8');
        found.set(next, contents);
        for (const [, include] of contents.matchAll(/schemaLocation="([^"/]+\.xsd)"/g)) queue.push(include);
      }
      return [...found].map(([fileName, contents]) => ({ fileName, contents }));
    })();
    loaded.set(name, files);
    files.catch(() => loaded.delete(name));
  }
  return files;
}

export async function findSchemaErrors(xml: string, schemaName: string): Promise<string[]> {
  const [schema, ...preload] = await loadSchema(schemaName);
  const result = await validateXML({
    xml: [{ fileName: 'documento.xml', contents: xml }],
    schema: [schema],
    preload,
    initialMemoryPages: 32 * memoryPages.MiB,
    maxMemoryPages: 128 * memoryPages.MiB,
  });
  if (result.valid) return [];
  return result.errors.map((e) => e.message.replace(/\{http[^}]*\}/g, ''));
}

/** Nome da tag → campo que o lojista reconhece. */
const FIELD_NAMES: Record<string, string> = {
  NCM: 'NCM do produto', CFOP: 'CFOP do produto', CEST: 'CEST do produto', cEAN: 'código de barras do produto',
  xProd: 'nome do produto', uCom: 'unidade do produto', IE: 'inscrição estadual', CNPJ: 'CNPJ', CPF: 'CPF',
  CEP: 'CEP', cMun: 'município', xBairro: 'bairro', xLgr: 'logradouro', nro: 'número do endereço', fone: 'telefone',
  xNome: 'nome ou razão social', serie: 'série', nNF: 'número da nota', cClassTrib: 'classificação IBS/CBS',
  xJust: 'justificativa', xCorrecao: 'texto da correção', infRespTec: 'dados do responsável técnico',
};

export async function assertValidXml(xml: string, schemaName: string): Promise<void> {
  const errors = await findSchemaErrors(xml, schemaName);
  if (errors.length === 0) return;
  const tag = errors[0].match(/Element '([^']+)'/)?.[1] || '';
  throw new FiscalError(
    422,
    'FISCAL_XML_INVALID',
    `A nota não passou na conferência do modelo oficial: confira ${FIELD_NAMES[tag] || `o campo ${tag || 'indicado'}`}. Nada foi enviado à SEFAZ.`,
    { sefazMessage: errors[0].slice(0, 300) },
  );
}
