/** Entrar com o Google. A biblioteca de login desce depois da primeira tela; quem toca antes espera por ela. */
export async function signInWithGoogle(): Promise<void> {
  const { openGoogleWindow } = await import('./firebaseApp.ts').catch(() => {
    throw new Error('O login não terminou de baixar. Confira a internet e recarregue a página.');
  });
  // O que a conta vai precisar desce enquanto a pessoa escolhe o e-mail.
  void import('./account.ts').catch(() => undefined);
  await openGoogleWindow();
}
