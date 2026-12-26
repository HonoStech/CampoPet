import imgRacao from '../assets/images/prod_racao_caes_1797277354456.webp';
import imgVet from '../assets/images/prod_suplemento_vet_1797277354959.webp';
import imgAcessorio from '../assets/images/prod_acessorios_pet_1797277355578.webp';
import imgPesca from '../assets/images/prod_pesca_equip_1797277355353.webp';
import imgJardinagem from '../assets/images/prod_jardinagem_agro_1797277355890.webp';
import type { Product } from '../types/domain.ts';
import {
  PUBLIC_DEMO_ANIMALS,
  PUBLIC_DEMO_BATCHES,
  PUBLIC_DEMO_CATEGORIES,
  PUBLIC_DEMO_CUSTOMERS,
  PUBLIC_DEMO_ORDERS,
  PUBLIC_DEMO_PRODUCT_SEEDS,
  PUBLIC_DEMO_REGISTER_SESSIONS,
  PUBLIC_DEMO_STORE,
  PUBLIC_DEMO_SUBSCRIPTIONS,
  PUBLIC_DEMO_VARIANTS,
  type DemoImageKey,
} from './publicDemoFixtures.ts';

const IMAGE_MAP: Record<DemoImageKey, string> = {
  racao: imgRacao,
  vet: imgVet,
  acessorio: imgAcessorio,
  pesca: imgPesca,
  jardinagem: imgJardinagem,
};

export const PUBLIC_DEMO_PRODUCTS: Product[] = PUBLIC_DEMO_PRODUCT_SEEDS.map(
  ({ imageKey, ...product }) => ({
    ...product,
    imageUrl: IMAGE_MAP[imageKey],
  }),
);

export {
  PUBLIC_DEMO_ANIMALS,
  PUBLIC_DEMO_BATCHES,
  PUBLIC_DEMO_CATEGORIES,
  PUBLIC_DEMO_CUSTOMERS,
  PUBLIC_DEMO_ORDERS,
  PUBLIC_DEMO_REGISTER_SESSIONS,
  PUBLIC_DEMO_STORE,
  PUBLIC_DEMO_SUBSCRIPTIONS,
  PUBLIC_DEMO_VARIANTS,
};
