import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProductBatch } from '../../types/domain.ts';
import { needsRecipe, recipeLots } from '../controlledSale.ts';
import { addDaysIsoDate, todayIsoDate } from '../utils.ts';

const lot = (id: string, quantity: number, days: number, movedAt: number, productId = 'p1') =>
  ({ id, productId, quantity, expiresAt: addDaysIsoDate(todayIsoDate(), days), updatedAt: { toMillis: () => movedAt } }) as ProductBatch;

test('needsRecipe: só os três tipos com receita entram no livro de controle especial', () => {
  assert.deepEqual(
    (['controle_especial', 'prescricao_veterinaria', 'agrotoxico', 'livre', 'somente_retirada'] as const).filter(needsRecipe),
    ['controle_especial', 'prescricao_veterinaria', 'agrotoxico'],
  );
});

test('recipeLots: quem ainda vai baixar escolhe entre lotes com saldo; quem já vendeu pode citar o que zerou ou venceu depois', () => {
  const lots = [lot('longe', 5, 90, 1), lot('perto', 5, 30, 2), lot('vencido', 3, -1, 3), lot('zerado', 0, 60, 4), lot('outro', 9, 30, 5, 'p2')];
  const ids = (isSold: boolean) => recipeLots(lots, 'p1', isSold).map((b) => b.id);
  assert.deepEqual(ids(false), ['perto', 'longe']);
  assert.deepEqual(ids(true), ['zerado', 'vencido', 'perto', 'longe'], 'o que saiu por último vem primeiro');
});
