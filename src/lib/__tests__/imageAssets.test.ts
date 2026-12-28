import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CANONICAL_PRODUCT_IMAGES,
  canonicalizeProductImageUrl,
  inferProductImageKey,
  resolveProductImage,
} from '../imageAssets.ts';

describe('imageAssets — resolução e auto-cura de URLs para desktop e mobile', () => {
  it('converte caminhos legados de dev (/src/assets/images/...) em URLs permanentes /images/', () => {
    const healed = canonicalizeProductImageUrl(
      '/src/assets/images/prod_racao_caes_1797277354456.webp',
    );
    assert.equal(healed, CANONICAL_PRODUCT_IMAGES.racao);

    const resolved = resolveProductImage('/src/assets/images/prod_suplemento_vet_1797277354959.jpg');
    assert.equal(resolved.src, '/images/prod_suplemento_vet.webp');
    assert.equal(resolved.fallbackSrc, '/images/prod_suplemento_vet.jpg');
    assert.ok(resolved.webpSrcSet?.includes('320w'));
    assert.ok(resolved.webpSrcSet?.includes('600w'));
  });

  it('recupera URLs antigas com hash de builds anteriores do Vite (/assets/prod_*-OLDHASH.webp)', () => {
    const healed = canonicalizeProductImageUrl(
      '/assets/prod_pesca_equip_1797277355353-OldHash99.webp',
    );
    assert.equal(healed, '/images/prod_pesca_equip.webp');

    const resolved = resolveProductImage(
      '/assets/prod_jardinagem_agro_1797277355890-ABC12345.jpg',
    );
    assert.equal(resolved.src, '/images/prod_jardinagem_agro.webp');
    assert.equal(resolved.fallbackSrc, '/images/prod_jardinagem_agro.jpg');
  });

  it('infere fallback coerente pela categoria quando imageUrl está vazio ou quebrado', () => {
    assert.equal(inferProductImageKey({ categoryName: 'Medicamentos' }), 'vet');
    assert.equal(inferProductImageKey({ categoryName: 'Pesca' }), 'pesca');
    assert.equal(inferProductImageKey({ categoryName: 'Jardinagem' }), 'jardinagem');
    assert.equal(inferProductImageKey({ categoryName: 'Acessórios' }), 'acessorio');

    const resolved = resolveProductImage('', { categoryName: 'Acessórios' });
    assert.equal(resolved.src, '/images/prod_acessorios_pet.webp');
  });

  it('preserva URLs externas https:// e data:image/ válidas mantendo fallback local', () => {
    const ext = resolveProductImage('https://cdn.exemplo.com/foto.webp', {
      categoryName: 'Rações',
    });
    assert.equal(ext.src, 'https://cdn.exemplo.com/foto.webp');
    assert.equal(ext.fallbackSrc, '/images/prod_racao_caes.jpg');
  });
});
