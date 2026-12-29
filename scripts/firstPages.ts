/**
 * Páginas do link da loja e do link dos planos: a mesma `index.html`, que já pede no começo os arquivos da tela que vai abrir
 * e não baixa a foto da entrada. Sem isso, o navegador só descobre esses arquivos depois que o sistema inicia.
 */
import type { Plugin } from 'vite';

/** Página gerada e a tela que ela abre. Quem escolhe a página é `server/publicPages.ts`. */
const PAGES = {
  'loja.html': 'src/components/PublicStorefrontShell.tsx',
  'planos.html': 'src/components/contracting/ContractingPage.tsx',
};

export type BuiltFile =
  | { type: 'asset'; source: string | Uint8Array }
  | { type: 'chunk'; facadeModuleId: string | null; imports: string[] };

export function buildFirstPages(files: Record<string, BuiltFile>): Record<string, string> {
  const index = files['index.html'];
  if (index?.type !== 'asset') throw new Error('A página index.html não foi gerada.');
  const html = String(index.source);
  const page = html.replace(/<link[^>]*hero_campo_pet[^>]*>\s*/, '');
  if (page === html) throw new Error('O pedido da foto da entrada mudou em index.html: ajuste scripts/firstPages.ts.');

  return Object.fromEntries(
    Object.entries(PAGES).map(([name, screen]) => {
      const first = Object.keys(files).find((file) => {
        const built = files[file];
        return built.type === 'chunk' && built.facadeModuleId?.replaceAll('\\', '/').endsWith(`/${screen}`);
      });
      if (!first) throw new Error(`A tela ${screen} não virou um arquivo próprio.`);
      const needed = new Set([first]);
      for (const file of needed) {
        const built = files[file];
        if (built?.type === 'chunk') for (const other of built.imports) needed.add(other);
      }
      const links = [...needed]
        .filter((file) => !html.includes(`/${file}"`))
        .map((file) => `    <link rel="modulepreload" crossorigin href="/${file}">\n`);
      return [name, page.replace(/ *<\/head>/, `${links.join('')}  </head>`)];
    }),
  );
}

export const firstPages = (): Plugin => ({
  name: 'campopet-first-pages',
  apply: 'build',
  enforce: 'post',
  generateBundle(_options, bundle) {
    for (const [fileName, source] of Object.entries(buildFirstPages(bundle))) {
      this.emitFile({ type: 'asset', fileName, source });
    }
  },
});
