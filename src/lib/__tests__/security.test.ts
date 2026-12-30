/** Segurança que não depende do servidor: senhas nos arquivos, código no login e proteções ligadas no Google. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { findSecrets, findSecretsInProject } from '../../../scripts/procurar-segredos.ts';
import { findAdminsWithoutCode, PROTECTIONS, reviewProtections, type GoogleProject } from '../../../scripts/seguranca-producao.ts';
import { describeSignInError } from '../errorHandling.ts';
import { askForCode, doOrConfirmAccount, readCodeRequest, watchCodeRequest } from '../secondFactor.ts';

test('SEG-11: nenhum arquivo do projeto traz chave, senha ou certificado', () => {
  assert.deepEqual(findSecretsInProject(), []);
  // Amostras falsas, montadas aqui para não serem encontradas pela própria busca.
  const samples: Array<[string, string]> = [
    ['chave privada', `${'-'.repeat(5)}BEGIN PRIVATE KEY${'-'.repeat(5)}\n${'A'.repeat(64)}`],
    ['credencial do Mercado Pago', ['APP', 'USR'].join('_') + `-${'1'.repeat(16)}-${'2'.repeat(6)}-${'a'.repeat(32)}`],
    ['chave do GitHub', `ghp_${'a'.repeat(36)}`],
    ['chave do Google', `AIza${'b'.repeat(35)}`],
  ];
  for (const [kind, value] of samples) {
    const [found] = findSecrets('server/x.ts', `linha 1\nconst k = '${value}';`);
    assert.deepEqual([found?.kind, found?.line], [kind, 2]);
    assert.doesNotMatch(JSON.stringify(found), /aaaa|bbbb|AAAA/, 'o aviso não repete o valor');
  }
  for (const file of ['.env', 'server/.env.production', 'cert/loja.pfx', 'service-account.json']) {
    assert.equal(findSecrets(file, '').length, 1, file);
  }
  assert.deepEqual(findSecrets('.env.example', 'APP_ENCRYPTION_KEY='), []);
});

test('SEG-12: código errado pode ser digitado de novo; o certo termina o login, e fechar ou vencer o prazo encerra', async () => {
  let changes = 0;
  const stop = watchCodeRequest(() => (changes += 1));
  const fail = (code: string) => Object.assign(new Error(code), { code });

  const signIn = askForCode(async (code) => {
    if (code !== '123456') throw fail('auth/invalid-verification-code');
    return 'entrou';
  });
  await assert.rejects(readCodeRequest()!.submit('000000'), { code: 'auth/invalid-verification-code' });
  assert.ok(readCodeRequest(), 'o pedido continua na tela');
  await readCodeRequest()!.submit('123456');
  assert.equal(await signIn, 'entrou');
  assert.equal(readCodeRequest(), null);
  assert.equal(changes, 2, 'a tela soube quando abrir e quando fechar');

  const canceled = askForCode(async () => 'nunca');
  readCodeRequest()!.cancel();
  await assert.rejects(canceled, { code: 'app/code-cancelled' });

  const expired = askForCode(async () => {
    throw fail('auth/totp-challenge-timeout');
  });
  const isRejected = assert.rejects(expired, { code: 'auth/totp-challenge-timeout' });
  await readCodeRequest()!.submit('123456');
  await isRejected;
  assert.equal(readCodeRequest(), null);
  stop();

  for (const code of ['auth/invalid-verification-code', 'auth/totp-challenge-timeout', 'app/code-cancelled']) {
    assert.doesNotMatch(describeSignInError(fail(code)), /auth\/|app\//, 'a pessoa lê português, não o código do erro');
  }
});

test('SEG-16: depois de confirmar a conta, o CampoPet pede o código de novo em vez de mandar o que já venceu', async () => {
  const done: string[] = [];
  let isAccountConfirmed = false;
  const googleAction = (name: string) => async () => {
    if (!isAccountConfirmed) throw Object.assign(new Error('login antigo'), { code: 'auth/requires-recent-login' });
    done.push(name);
  };
  const askAgain = async () => void done.push('pediu o código');

  const afterCode = await doOrConfirmAccount(googleAction('mandou o código antigo'), askAgain);
  const afterTurnOff = await doOrConfirmAccount(googleAction('desligou'));
  isAccountConfirmed = true;
  await afterCode?.();
  await afterTurnOff?.();
  assert.deepEqual(done, ['pediu o código', 'desligou'], 'o que não depende de código continua de onde parou');

  assert.equal(await doOrConfirmAccount(googleAction('direto')), null, 'com o login recente, não há o que confirmar');
  await assert.rejects(doOrConfirmAccount(async () => Promise.reject(new Error('sem internet'))), /sem internet/);
});

/** Imita as duas APIs do Google guardando o que foi ligado. */
function fakeGoogle({ failing = '' } = {}) {
  const calls: string[] = [];
  const saved = { schedules: [] as object[], database: {} as Record<string, unknown>, mfa: undefined as unknown };
  const project = {
    database: async (method: string, path: string, body: Record<string, unknown> = {}) => {
      calls.push(`${method} ${path}`);
      if (failing && `${method} ${path}`.includes(failing)) throw new Error('billing');
      if (path === '/backupSchedules') {
        if (method === 'POST') saved.schedules.push(body);
        return { backupSchedules: saved.schedules };
      }
      if (method === 'PATCH') Object.assign(saved.database, body);
      return saved.database;
    },
    signIn: {
      getProjectConfig: async () => ({ multiFactorConfig: saved.mfa }),
      updateProjectConfig: async (config: { multiFactorConfig: unknown }) => {
        calls.push('updateProjectConfig');
        saved.mfa = config.multiFactorConfig;
      },
    },
  } as unknown as GoogleProject;
  return { project, calls, saved };
}

test('SEG-13: conferir não muda nada no Google; ligar liga só o que falta, e uma falha não impede o resto', async () => {
  const google = fakeGoogle();
  const statuses = async (shouldTurnOn: boolean) => (await reviewProtections(google.project, { shouldTurnOn })).map(({ status }) => status);

  assert.deepEqual(await statuses(false), PROTECTIONS.map(() => 'off'));
  assert.ok(google.calls.every((call) => call.startsWith('GET')), 'conferir só lê');
  assert.deepEqual(await statuses(true), PROTECTIONS.map(() => 'turned_on'));
  assert.deepEqual(google.saved.schedules, [
    { retention: '604800s', dailyRecurrence: {} },
    { retention: '2419200s', weeklyRecurrence: { day: 'SUNDAY' } },
  ]);
  assert.deepEqual(google.saved.database, {
    pointInTimeRecoveryEnablement: 'POINT_IN_TIME_RECOVERY_ENABLED',
    deleteProtectionState: 'DELETE_PROTECTION_ENABLED',
  });
  assert.deepEqual(await statuses(true), PROTECTIONS.map(() => 'on'), 'repetir não cria cópia em dobro');
  assert.equal(google.saved.schedules.length, 2);

  const broken = fakeGoogle({ failing: 'POST /backupSchedules' });
  const results = await reviewProtections(broken.project, { shouldTurnOn: true });
  assert.deepEqual(results.map(({ status }) => status), ['failed', 'failed', 'turned_on', 'turned_on', 'turned_on']);
  assert.equal(results[0].error, 'billing');
});

test('SEG-17: o aviso de quem está sem o código vale para os dois jeitos de ser administrador geral', async () => {
  const user = (uid: string, isAdmin: boolean, factorId: 'totp' | 'phone' | '') => ({
    uid,
    email: `${uid}@plataforma.example`,
    customClaims: isAdmin ? { super_admin: true } : undefined,
    multiFactor: { enrolledFactors: factorId ? [{ factorId }] : [] },
  });
  const pages: Record<string, object> = {
    '': { users: [user('permissao', true, ''), user('permissao_com_codigo', true, 'totp'), user('so_sms', true, 'phone'), user('lojista', false, '')], pageToken: 'p2' },
    p2: { users: [user('cadastro', false, ''), user('cadastro_com_codigo', false, 'totp')] },
  };
  const auth = { listUsers: async (_max: number, pageToken = '') => pages[pageToken] } as unknown as Parameters<typeof findAdminsWithoutCode>[0];
  assert.deepEqual(await findAdminsWithoutCode(auth, ['cadastro', 'cadastro_com_codigo']), [
    'permissao@plataforma.example',
    'so_sms@plataforma.example',
    'cadastro@plataforma.example',
  ]);
});
