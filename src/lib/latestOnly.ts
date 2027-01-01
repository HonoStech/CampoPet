/** Cada chamada marca um pedido novo e devolve a pergunta "ainda sou o mais recente?": a resposta atrasada não apaga a nova. */
export function latestOnly(): () => () => boolean {
  let last = 0;
  return () => {
    const mine = (last += 1);
    return () => mine === last;
  };
}
